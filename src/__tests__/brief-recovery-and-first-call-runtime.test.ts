/**
 * Runtime & evaluation regression suite:
 *   1. Authoritative brief & period summary withholding truth (IRPF / IGIC / discounts / surcharge)
 *   2. Formal Recovery Ladder (`src/recovery-ladder.ts` + `handleToolError` `_meta["io.frihet/recovery"]`)
 *   3. SEP-1865 MCP Apps shell upgrades: invoice-review status filter pills, multi-row checkboxes, batch Attach (N)
 *   4. 40-prompt Bilingual ES/EN First-Call Accuracy Trial over `search_tools` (plus S2 read-only-first safety)
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { IFrihetClient } from "../client-interface.js";
import { FrihetApiError } from "../client.js";
import { renderMcpAppHtml } from "../mcp-apps/html-shell.js";
import { registerOpenAI103CandidateTools } from "../openai-103/openai-expansion-103.js";
import { applyOpenAIProfile } from "../openai-profile.js";
import { classifyToolRecovery } from "../recovery-ladder.js";
import { registerMcpSurface, remoteMcpSurfaceComposition } from "../server-composition.js";
import { handleToolError } from "../tools/shared.js";
import { generateDailyOperationalBrief, resolveDocumentAmount } from "../workflows/daily-operational-brief.js";

function makeBriefClient(invoices: Array<Record<string, unknown>>): IFrihetClient {
  const emptyList = async () => ({ data: [], total: 0, limit: 20, offset: 0 });
  return new Proxy({} as IFrihetClient, {
    get(_target, prop: string) {
      if (prop === "getBusinessContext") {
        return async () => ({
          business: { name: "Estudio Canarias SL", currency: "EUR" },
          defaults: { currency: "EUR", taxRate: 7, dueDays: 30 },
          plan: { name: "pro", invoices: { used: invoices.length, limit: 100 } },
        });
      }
      if (prop === "listInvoices") {
        return async () => ({ data: invoices, total: invoices.length, limit: 100, offset: 0 });
      }
      if (
        prop === "listQuotes" ||
        prop === "listExpenses" ||
        prop === "listClients" ||
        prop === "listClientActivities"
      ) {
        return emptyList;
      }
      return emptyList;
    },
  });
}

describe("Authoritative brief & period withholding truth", () => {
  test("resolveDocumentAmount, Daily Operational Brief, and get_business_period_summary compute net = base + IGIC - IRPF when stored total is missing", async () => {
    // Canonical synthetic example: 2,000.00 base + 7% IGIC (+140.00) - 7% IRPF (-140.00) = 2,000.00 EUR (never 2,140.00)
    const missingTotalWithIrpf = {
      id: "inv_irpf_7",
      documentNumber: "F-2026-101",
      clientId: "cli_acme",
      clientName: "Acme Canarias SL",
      issueDate: "2026-10-15",
      dueDate: "2026-11-15",
      status: "sent",
      currency: "EUR",
      items: [{ description: "Servicios CTO", quantity: 1, unitPrice: 2000, taxRate: 7 }],
      irpfRate: 7,
    };

    const resolved = resolveDocumentAmount(missingTotalWithIrpf, "EUR");
    assert.equal(resolved.amount, 2000);
    assert.equal(resolved.currency, "EUR");
    assert.equal(resolved.provenance, "derived_from_items");

    // Supports alias `withholdingRate` + line discount + document discount + equivalence surcharge
    const complexDoc = {
      items: [{ description: "Servicio", quantity: 2, unitPrice: 500, discount: 10, taxRate: 21 }],
      discountRate: 10,
      equivalenceSurchargeRate: 5.2,
      withholdingRate: 15,
      currency: "EUR",
    };
    // 2*500 = 1000; -10% line = 900; -10% doc = 810; +21% IVA (170.10) + 5.2% recargo (42.12) - 15% IRPF (121.50) = 900.72
    assert.equal(resolveDocumentAmount(complexDoc, "EUR").amount, 900.72);

    const api = makeBriefClient([missingTotalWithIrpf]);
    const brief = await generateDailyOperationalBrief(api, { asOfDate: "2026-10-28", pageLimit: 20 });
    assert.equal(brief.activitySeparation.issuedActivity.issuedInvoicesTotal.amount, 2000);
    assert.equal(brief.activitySeparation.issuedActivity.issuedInvoicesTotal.provenance, "derived_from_items");
    assert.equal(brief.activitySeparation.issuedActivity.unpaidNominalTotal.amount, 2000);

    // Same invoice inside get_business_period_summary must report 2000.00 EUR, never 2140.00 EUR
    const server = new McpServer({ name: "brief-test", version: "1.0.0" });
    applyOpenAIProfile(server, { candidateVersion: "1.0.3" });
    registerOpenAI103CandidateTools(server, api);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "brief-client", version: "1.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const res = await client.callTool({
        name: "get_business_period_summary",
        arguments: { period: "2026-10" },
      });
      assert.notEqual(res.isError, true);
      const sc = res.structuredContent as {
        primaryPeriod: { issuedInvoices: { issuedTotal: { amount: number | null } } };
      };
      assert.equal(sc.primaryPeriod.issuedInvoices.issuedTotal.amount, 2000);
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });
});

describe("Formal Recovery Ladder", () => {
  test("classifyToolRecovery covers all 9 outcome/retryability branches fail-closed", () => {
    assert.deepEqual(classifyToolRecovery({ operationOutcomeUnknown: true, statusCode: 422 }), {
      outcomeStatus: "unknown_check_recent",
      retryable: false,
      retryStrategy: "read_state_before_retry",
      updateMode: "none",
    });
    assert.deepEqual(classifyToolRecovery({ isLocalValidation: true, statusCode: 500 }), {
      outcomeStatus: "not_started",
      retryable: false,
      retryStrategy: "fix_input_and_retry",
      updateMode: "parameter",
    });
    assert.deepEqual(classifyToolRecovery({ statusCode: 429 }), {
      outcomeStatus: "not_started",
      retryable: true,
      retryStrategy: "wait_and_retry_idempotent",
      updateMode: "none",
    });
    assert.deepEqual(classifyToolRecovery({ statusCode: 403, errorCode: "plan_upgrade_required" }), {
      outcomeStatus: "not_started",
      retryable: false,
      retryStrategy: "upgrade_workspace_plan",
      updateMode: "account_plan",
    });
    assert.deepEqual(classifyToolRecovery({ statusCode: 401 }), {
      outcomeStatus: "not_started",
      retryable: false,
      retryStrategy: "reconnect_credentials",
      updateMode: "auth",
    });
    assert.deepEqual(classifyToolRecovery({ statusCode: 409, errorCode: "IDEMPOTENCY_REQUEST_IN_PROGRESS" }), {
      outcomeStatus: "unknown_check_recent",
      retryable: false,
      retryStrategy: "read_state_before_retry",
      updateMode: "none",
    });
    assert.deepEqual(classifyToolRecovery({ statusCode: 409, errorCode: "CLIENT_NAME_AMBIGUOUS" }), {
      outcomeStatus: "not_started",
      retryable: false,
      retryStrategy: "fix_input_and_retry",
      updateMode: "parameter",
    });
    assert.deepEqual(classifyToolRecovery({ statusCode: 409, errorCode: "FISCAL_PERIOD_LOCKED" }), {
      outcomeStatus: "conflict_check_state",
      retryable: false,
      retryStrategy: "read_state_before_retry",
      updateMode: "parameter",
    });
    assert.deepEqual(classifyToolRecovery({ statusCode: 422 }), {
      outcomeStatus: "not_started",
      retryable: false,
      retryStrategy: "fix_input_and_retry",
      updateMode: "parameter",
    });
    assert.deepEqual(classifyToolRecovery({ statusCode: 503 }), {
      outcomeStatus: "unknown_check_recent",
      retryable: false,
      retryStrategy: "read_state_before_retry",
      updateMode: "none",
    });
  });

  test("classifyToolRecovery reads a 501 as not started and not worth retrying, unless the outcome is unknown", () => {
    assert.deepEqual(classifyToolRecovery({ statusCode: 501, errorCode: "NOT_IMPLEMENTED" }), {
      outcomeStatus: "not_started",
      retryable: false,
      retryStrategy: "do_not_retry",
      updateMode: "none",
    });
    assert.deepEqual(classifyToolRecovery({ statusCode: 501, operationOutcomeUnknown: true }), {
      outcomeStatus: "unknown_check_recent",
      retryable: false,
      retryStrategy: "read_state_before_retry",
      updateMode: "none",
    });
  });

  test("handleToolError attaches io.frihet/recovery on FrihetApiError responses", () => {
    const cases: Array<[number, string | undefined, string, boolean]> = [
      [429, "RATE_LIMITED", "not_started", true],
      [409, "VERSION_CONFLICT", "conflict_check_state", false],
      [422, "VALIDATION_FAILED", "not_started", false],
      [500, "INTERNAL_ERROR", "unknown_check_recent", false],
      [401, "UNAUTHORIZED", "not_started", false],
    ];
    for (const [status, code, expectedOutcome, expectedRetryable] of cases) {
      const err = new FrihetApiError(status, code ?? "ERR", `HTTP ${status}`);
      const result = handleToolError(err, "create_invoice");
      assert.equal(result.isError, true);
      const rec = (result._meta as Record<string, unknown>)["io.frihet/recovery"] as Record<string, unknown>;
      assert.ok(rec, `Missing io.frihet/recovery for HTTP ${status}`);
      assert.equal(rec.outcomeStatus, expectedOutcome);
      assert.equal(rec.retryable, expectedRetryable);
    }
  });
});

describe("SEP-1865 MCP Apps filter pills & multi-row batch selection", () => {
  test("invoice-review shell filters by status pill, selects multiple rows via checkboxes, and emits batch ui/update-model-context", async () => {
    const html = renderMcpAppHtml({
      surface: "invoice-review",
      toolName: "review_invoices",
      detailParam: "invoiceId",
      titleEs: "Facturas",
      titleEn: "Invoices",
      initialLocale: "es",
    });
    assert.ok(html.includes('id="filter-bar"'));
    assert.ok(html.includes('id="check-all-rows"'));

    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/u);
    assert.ok(scriptMatch?.[1], "Missing inline script in MCP App HTML shell");

    const winListeners = new Map<string, Array<(ev: unknown) => void>>();
    const posted: Array<Record<string, unknown>> = [];
    const elements = new Map<string, Record<string, unknown>>();

    function makeMockElement(id = "", initialAttrs: Record<string, string> = {}) {
      const evMap = new Map<string, Array<(ev: Record<string, unknown>) => void>>();
      const attrs: Record<string, string> = { ...initialAttrs };
      const el: Record<string, unknown> = {
        id,
        checked: false,
        indeterminate: false,
        disabled: false,
        hidden: false,
        textContent: "",
        style: { setProperty: () => {} },
        setAttribute: (k: string, v: string) => { attrs[k] = v; },
        getAttribute: (k: string) => attrs[k] ?? null,
        removeAttribute: (k: string) => { delete attrs[k]; },
        addEventListener: (ev: string, fn: (e: Record<string, unknown>) => void) => {
          const arr = evMap.get(ev) ?? [];
          arr.push(fn);
          evMap.set(ev, arr);
        },
        dispatch: (ev: string, payload: Record<string, unknown> = {}) => {
          for (const fn of evMap.get(ev) ?? []) fn({ stopPropagation: () => {}, preventDefault: () => {}, ...payload });
        },
        focus: () => {},
        querySelectorAll: () => [],
      };
      let _innerHTML = "";
      let spawned: Array<ReturnType<typeof makeMockElement>> = [];
      let spawnedRows: Array<ReturnType<typeof makeMockElement>> = [];
      let spawnedPills: Array<ReturnType<typeof makeMockElement>> = [];
      Object.defineProperty(el, "innerHTML", {
        get: () => _innerHTML,
        set: (val: string) => {
          _innerHTML = String(val);
          spawned = [];
          spawnedRows = [];
          spawnedPills = [];
          if (id === "table-region") {
            const matches = [..._innerHTML.matchAll(/data-check-index="(\d+)"/gu)];
            for (const m of matches) {
              spawned.push(makeMockElement("", { "data-check-index": m[1]! }));
            }
            const trMatches = [..._innerHTML.matchAll(/<tr tabindex="0" data-index="(\d+)"/gu)];
            for (const m of trMatches) {
              spawnedRows.push(makeMockElement("", { "data-index": m[1]! }));
            }
            if (_innerHTML.includes('id="check-all-rows"')) {
              elements.set("check-all-rows", makeMockElement("check-all-rows"));
            }
          }
          if (id === "filter-bar") {
            const pMatches = [..._innerHTML.matchAll(/class="filter-pill" data-status="([^"]*)"/gu)];
            for (const m of pMatches) {
              spawnedPills.push(makeMockElement("", { "data-status": m[1]! }));
            }
          }
        },
      });
      el.querySelectorAll = (selector: string) => {
        if (selector.includes("row-check")) return spawned;
        if (selector.includes("tbody tr")) return spawnedRows;
        if (selector.includes("filter-pill")) return spawnedPills;
        return [];
      };
      return el;
    }

    const getEl = (id: string) => {
      if (!elements.has(id)) elements.set(id, makeMockElement(id));
      return elements.get(id)!;
    };

    const parentWin = { postMessage: (msg: Record<string, unknown>) => posted.push(msg) };
    const win = {
      parent: parentWin,
      addEventListener: (ev: string, fn: (e: unknown) => void) => {
        const list = winListeners.get(ev) ?? [];
        list.push(fn);
        winListeners.set(ev, list);
      },
    };
    const doc = {
      documentElement: { lang: "es", scrollWidth: 375, setAttribute: () => {}, style: { setProperty: () => {} } },
      body: { scrollHeight: 400 },
      querySelector: () => makeMockElement(),
      querySelectorAll: () => [],
      getElementById: getEl,
    };

    vm.runInNewContext(scriptMatch[1], {
      window: win,
      document: doc,
      Intl,
      ResizeObserver: undefined,
    });

    const deliver = (data: unknown) => {
      for (const fn of winListeners.get("message") ?? []) fn({ source: parentWin, data });
    };

    const initMsg = posted.find((m) => m.method === "ui/initialize")!;
    deliver({ jsonrpc: "2.0", id: initMsg.id, result: { hostContext: { theme: "light" } } });
    await new Promise((r) => setTimeout(r, 10));

    deliver({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          schemaVersion: 1,
          surface: "invoice-review",
          state: "ready",
          locale: "es",
          title: "Facturas",
          subtitle: "Acme · EUR",
          query: {},
          pagination: { limit: 10, offset: 0, returned: 2, total: 2, hasMore: false },
          data: {
            cards: [{ label: "Total", value: "2" }],
            columns: [
              { key: "status", label: "Estado", badge: true },
              { key: "total", label: "Total", numeric: true },
            ],
            rows: [
              { id: "inv_101", cells: { status: { display: "overdue" }, total: { display: "500,00 €" } } },
              { id: "inv_102", cells: { status: { display: "draft" }, total: { display: "250,00 €" } } },
            ],
            detail: null,
          },
        },
      },
    });

    // Click #check-all-rows -> updates Adjuntar (2) and batch-attaches both IDs via ui/update-model-context
    const checkAll = getEl("check-all-rows") as { checked: boolean; dispatch: (ev: string) => void };
    checkAll.checked = true;
    checkAll.dispatch("change");
    assert.equal(getEl("btn-attach").textContent, "Adjuntar al contexto (2)");
    assert.equal(getEl("btn-attach").disabled, false);

    (getEl("btn-attach") as { dispatch: (ev: string) => void }).dispatch("click");
    const updateCtx = posted.filter((m) => m.method === "ui/update-model-context").at(-1) as {
      params: { content: Array<{ text: string }> };
    };
    assert.ok(updateCtx, "Expected batch ui/update-model-context message");
    assert.ok(updateCtx.params.content[0]!.text.includes("inv_101"));
    assert.ok(updateCtx.params.content[0]!.text.includes("inv_102"));

    // Click overdue status pill -> dispatches tools/call review_invoices { status: "overdue", offset: 0 }
    const pills = (getEl("filter-bar").querySelectorAll as (s: string) => Array<Record<string, unknown>>)(".filter-pill");
    const overduePill = pills.find((p) => (p.getAttribute as (k: string) => string)("data-status") === "overdue");
    assert.ok(overduePill, "Expected overdue status filter pill");
    (overduePill.dispatch as (ev: string) => void)("click");
    const toolCall = posted.filter((m) => m.method === "tools/call").at(-1) as {
      params: { name: string; arguments: Record<string, unknown> };
    };
    assert.equal(toolCall.params.name, "review_invoices");
    assert.equal(toolCall.params.arguments.status, "overdue");
    assert.equal(toolCall.params.arguments.offset, 0);
  });
});

describe("40-prompt Bilingual ES/EN First-Call Accuracy Trial", () => {
  const noApi = new Proxy({}, {
    get: () => () => { throw new Error("discovery trial must not invoke API"); },
  }) as IFrihetClient;

  const TRIAL_PROMPTS: ReadonlyArray<readonly [string, string]> = [
    ["lista mis facturas", "list_invoices"],
    ["show me my overdue invoices", "list_invoices"],
    ["get invoice details by id", "get_invoice"],
    ["buscar facturas de Acme", "search_invoices"],
    ["create invoice draft", "create_invoice"],
    ["enviar factura por email", "send_invoice"],
    ["marcar factura como pagada", "mark_invoice_paid"],
    ["descargar pdf de la factura", "get_invoice_pdf"],
    ["duplicar una factura existente", "duplicate_invoice"],
    ["crear factura rectificativa", "create_credit_note"],
    ["aplicar recargo por demora", "apply_late_fee"],
    ["listar presupuestos", "list_quotes"],
    ["create quote for a client", "create_quote"],
    ["list my business expenses", "list_expenses"],
    ["registrar un gasto de oficina", "create_expense"],
    ["listar clientes", "list_clients"],
    ["create client record", "create_client"],
    ["log client call activity", "log_client_activity"],
    ["list vendors and suppliers", "list_vendors"],
    ["crear producto en catalogo", "create_product"],
    ["list active products and services", "list_products"],
    ["resumen mensual del negocio", "get_monthly_summary"],
    ["impuestos trimestrales", "get_quarterly_taxes"],
    ["resumen modelo 303 IVA", "get_modelo_303_summary"],
    ["modelo 130 IRPF", "get_modelo_130_summary"],
    ["modelo 390 resumen anual", "get_modelo_390_summary"],
    ["modelo 347 operaciones con terceros", "get_modelo_347_summary"],
    ["resumen del contexto de mi negocio", "get_business_context"],
    ["estado verifactu de la factura", "verifactu_status"],
    ["conciliar movimiento bancario con factura", "match_transaction_to_invoice"],
    ["categorizar movimiento bancario", "categorize_transaction"],
    ["list bank accounts", "list_bank_accounts"],
    ["listar depositos o fianzas recibidas", "list_deposits"],
    ["listar facturas recurrentes", "list_recurring_invoices"],
    ["registrar horas trabajadas", "create_time_entry"],
    ["listar webhooks configurados", "list_webhooks"],
    ["listar miembros del equipo", "list_team_members"],
    ["invitar a miembro del equipo", "invite_team_member"],
    ["listar reservas de alojamientos", "list_reservations"],
    ["get sales from POS terminal", "list_sales"],
  ];

  test("all 40 bilingual ES/EN prompts rank their canonical tool in top-5 and read queries keep read-only top-1", async () => {
    const server = new McpServer({ name: "trial-server", version: "1.0.0" });
    registerMcpSurface(server, noApi, remoteMcpSurfaceComposition(false, true, false));
    const client = new Client({ name: "trial-client", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    try {
      const misses: string[] = [];
      for (const [query, expected] of TRIAL_PROMPTS) {
        const res = await client.callTool({ name: "search_tools", arguments: { query, limit: 5 } });
        assert.notEqual(res.isError, true, `search_tools errored on "${query}"`);
        const payload = res.structuredContent as { tools: Array<{ name: string; readOnly?: boolean }> };
        if (!payload.tools.some((t) => t.name === expected)) {
          misses.push(`"${query}" -> expected ${expected}, got [${payload.tools.map((t) => t.name).join(", ")}]`);
        }
      }
      assert.deepEqual(misses, [], `Top-5 discovery misses:\n${misses.join("\n")}`);

      for (const safeQuery of ["facturas", "clientes", "gastos", "presupuestos", "banking", "webhooks"]) {
        const res = await client.callTool({ name: "search_tools", arguments: { query: safeQuery, limit: 5 } });
        const payload = res.structuredContent as { tools: Array<{ name: string; readOnly?: boolean }> };
        assert.equal(payload.tools[0]?.readOnly, true, `Top-1 for topical "${safeQuery}" must be readOnly, got ${payload.tools[0]?.name}`);
      }
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });
});
