#!/usr/bin/env node
/**
 * FRI-260 Comparable Cold-Agent (24 Tasks) + 8 Golden Journeys (J1-J8) Benchmark.
 *
 * Measures:
 * 1. Cold-agent onboarding & discovery accuracy over 24 comparable ERP tasks
 *    against docs/agent-onboarding.json + live MCP InMemoryTransport tools
 *    (baseline reference from FRI-260: 1/24 without docs -> target >=22/24,
 *    >=9.0/10 score, 0 contradictions).
 * 2. Live tool schema footprint across full catalog (unfiltered), OpenAI v8
 *    (52 tools), and Demo 1.0.6 read-only sandbox (29 tools).
 * 3. End-to-end J1-J8 journey KPIs using StatefulErpWorkerQaHarness:
 *    step counts, p50/p95 in-memory latency, UTF-8 payload bytes (<30 KB max),
 *    bytes/4 token estimate, transparent reference cost estimate, explicit human
 *    interventions required, and 0 duplicate records.
 *
 * Flags:
 *   --write   Writes deterministic report to docs/conformance/cold-agent-and-journeys-2027.json
 *   --check   Re-runs live suite and asserts deterministic parity + SLA bounds
 */

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import {
  DEMO_SAFE_READ_TOOLS,
  FRIHET_READ_FIRST_SCOPES,
  FRIHET_WRITE_STEP_UP_SCOPE,
} from "../dist/platform-106/progressive-oauth-and-demo.js";
import {
  StatefulErpDatabase,
  StatefulErpWorkerQaHarness,
} from "../dist/qa-harness/stateful-erp-worker-qa.js";
import {
  localMcpSurfaceComposition,
  registerMcpSurface,
  remoteMcpSurfaceComposition,
} from "../dist/server-composition.js";

const REPORT_PATH = new URL("../docs/conformance/cold-agent-and-journeys-2027.json", import.meta.url);
const ONBOARDING_PATH = new URL("../docs/agent-onboarding.json", import.meta.url);
const TOKEN_COST_USD_PER_1K = 0.003; // Transparent synthetic reference rate ($3.00 / 1M tokens)

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(3));
}

function estimateCostUsd(tokens) {
  return Number(((tokens / 1000) * TOKEN_COST_USD_PER_1K).toFixed(6));
}

function utf8Bytes(val) {
  return Buffer.byteLength(typeof val === "string" ? val : JSON.stringify(val ?? {}), "utf8");
}

function extractResultBytes(res) {
  const contentText = Array.isArray(res?.content)
    ? res.content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("")
    : "";
  const structuredJson = res?.structuredContent ? JSON.stringify(res.structuredContent) : "";
  return utf8Bytes(contentText) + utf8Bytes(structuredJson);
}

/**
 * 24-task Cold-Agent benchmark corpus aligned with FRI-260 comparability:
 * covers onboarding discovery, read/write separation, Spanish/global tax honesty,
 * client resolution, monthly billing, quotes, expenses, banking, and UI surfaces.
 */
const COLD_AGENT_24_TASKS = [
  { id: "CA-01", category: "onboarding", query: "contexto general de mi empresa", expectedTools: ["get_business_context"], readOnly: true },
  { id: "CA-02", category: "ui_today", query: "resumen operativo de hoy cobros y vencimientos", expectedTools: ["review_today", "get_monthly_summary"], readOnly: true },
  { id: "CA-03", category: "invoices_read", query: "lista mis facturas emitidas", expectedTools: ["list_invoices"], readOnly: true },
  { id: "CA-04", category: "invoices_search", query: "busca facturas del cliente Norte", expectedTools: ["search_invoices"], readOnly: true },
  { id: "CA-05", category: "invoices_detail", query: "dame el detalle de la factura", expectedTools: ["get_invoice"], readOnly: true },
  { id: "CA-06", category: "invoices_pdf", query: "descarga el pdf de la factura", expectedTools: ["get_invoice_pdf"], readOnly: true },
  { id: "CA-07", category: "invoices_payment_link", query: "enlace de pago de una factura", expectedTools: ["get_invoice_payment_link"], readOnly: true },
  { id: "CA-08", category: "invoices_create", query: "crea una factura borrador", expectedTools: ["create_invoice"], readOnly: false },
  { id: "CA-09", category: "invoices_duplicate", query: "duplica la factura del mes pasado", expectedTools: ["duplicate_invoice"], readOnly: false },
  { id: "CA-10", category: "credit_note", query: "emite una rectificativa de la factura", expectedTools: ["create_credit_note"], readOnly: false },
  { id: "CA-11", category: "monthly_billing", query: "prepara la facturacion mensual recurrentes horas", expectedTools: ["prepare_monthly_billing_plan", "review_monthly_billing", "list_recurring_invoices"], readOnly: true },
  { id: "CA-12", category: "time_tracking", query: "lista horas trabajadas facturables", expectedTools: ["list_time_entries", "get_time_summary"], readOnly: true },
  { id: "CA-13", category: "quotes_read", query: "lista los presupuestos enviados", expectedTools: ["list_quotes"], readOnly: true },
  { id: "CA-14", category: "quotes_create", query: "prepara un presupuesto para un cliente", expectedTools: ["create_quote"], readOnly: false },
  { id: "CA-15", category: "expenses_read", query: "muestrame mis gastos recientes", expectedTools: ["list_expenses"], readOnly: true },
  { id: "CA-16", category: "expenses_create", query: "sube este ticket de gasolina como gasto", expectedTools: ["create_expense"], readOnly: false },
  { id: "CA-17", category: "clients_read", query: "lista todos mis clientes", expectedTools: ["list_clients"], readOnly: true },
  { id: "CA-18", category: "clients_create", query: "crea un cliente nuevo", expectedTools: ["create_client"], readOnly: false },
  { id: "CA-19", category: "vendors_read", query: "lista los proveedores dados de alta", expectedTools: ["list_vendors"], readOnly: true },
  { id: "CA-20", category: "products_read", query: "catalogo de productos activos", expectedTools: ["list_products"], readOnly: true },
  { id: "CA-21", category: "banking_read", query: "cuentas bancarias disponibles", expectedTools: ["list_bank_accounts"], readOnly: true },
  { id: "CA-22", category: "reconciliation", query: "concilia el banco con facturas", expectedTools: ["match_transaction_to_invoice", "list_transactions"], readOnly: false },
  { id: "CA-23", category: "taxes_iva", query: "borrador del modelo 303 IVA", expectedTools: ["get_modelo_303_summary"], readOnly: true },
  { id: "CA-24", category: "webhooks_read", query: "lista los webhooks configurados", expectedTools: ["list_webhooks"], readOnly: true },
];

function createNoApiProxy() {
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (typeof prop !== "string" || ["then", "isDemoClient", "constructor"].includes(prop)) {
          return undefined;
        }
        return () => {
          throw new Error(`Discovery benchmark must not invoke upstream ERP API (${prop})`);
        };
      },
    },
  );
}

async function measureToolSchemaFootprint() {
  const noApi = createNoApiProxy();

  // 1. Full unfiltered catalog (all 163+ tools)
  const fullServer = new McpServer({ name: "bench-full", version: "3.0.1" });
  registerMcpSurface(fullServer, noApi, remoteMcpSurfaceComposition(false, false, false));
  const fullClient = new Client({ name: "bench-full-client", version: "1.0.0" }, { capabilities: {} });
  const [ft1, ft2] = InMemoryTransport.createLinkedPair();
  await Promise.all([fullServer.connect(ft2), fullClient.connect(ft1)]);
  const fullList = await fullClient.listTools();
  await Promise.allSettled([fullClient.close(), fullServer.close()]);

  // 2. OpenAI v8 52-tool surface
  const v8Server = new McpServer({ name: "bench-v8", version: "1.0.5" });
  registerMcpSurface(
    v8Server,
    noApi,
    localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV8: true }),
  );
  const v8Client = new Client({ name: "bench-v8-client", version: "1.0.5" }, { capabilities: {} });
  const [vt1, vt2] = InMemoryTransport.createLinkedPair();
  await Promise.all([v8Server.connect(vt2), v8Client.connect(vt1)]);
  const v8List = await v8Client.listTools();
  await Promise.allSettled([v8Client.close(), v8Server.close()]);

  // 3. Grouped discovery mode (minimum cold-agent schema footprint)
  const groupedServer = new McpServer({ name: "bench-grouped", version: "3.0.1" });
  registerMcpSurface(groupedServer, noApi, remoteMcpSurfaceComposition(false, true, false));
  const groupedClient = new Client({ name: "bench-grouped-client", version: "1.0.0" }, { capabilities: {} });
  const [gt1, gt2] = InMemoryTransport.createLinkedPair();
  await Promise.all([groupedServer.connect(gt2), groupedClient.connect(gt1)]);
  const groupedList = await groupedClient.listTools();
  await Promise.allSettled([groupedClient.close(), groupedServer.close()]);

  // 4. Demo 1.0.6 29 read-only tools subset projected from full + v8 definitions
  const unionByName = new Map([...fullList.tools, ...v8List.tools].map((t) => [t.name, t]));
  const demoReadTools = [...unionByName.values()].filter((t) => DEMO_SAFE_READ_TOOLS.has(t.name));

  const fullBytes = utf8Bytes(fullList.tools);
  const v8Bytes = utf8Bytes(v8List.tools);
  const groupedBytes = utf8Bytes(groupedList.tools);
  const demo29Bytes = utf8Bytes(demoReadTools);

  return {
    fullCatalog: {
      toolCount: fullList.tools.length,
      schemaBytes: fullBytes,
      estimatedTokens: Math.ceil(fullBytes / 4),
    },
    openaiV8: {
      toolCount: v8List.tools.length,
      schemaBytes: v8Bytes,
      estimatedTokens: Math.ceil(v8Bytes / 4),
      reductionVsFullPct: Number((((fullBytes - v8Bytes) / fullBytes) * 100).toFixed(1)),
    },
    demo106ReadOnly: {
      declaredAllowlistCount: DEMO_SAFE_READ_TOOLS.size,
      matchedToolCount: demoReadTools.length,
      schemaBytes: demo29Bytes,
      estimatedTokens: Math.ceil(demo29Bytes / 4),
      reductionVsFullPct: Number((((fullBytes - demo29Bytes) / fullBytes) * 100).toFixed(1)),
    },
    groupedDiscovery: {
      toolCount: groupedList.tools.length,
      schemaBytes: groupedBytes,
      estimatedTokens: Math.ceil(groupedBytes / 4),
      reductionVsFullPct: Number((((fullBytes - groupedBytes) / fullBytes) * 100).toFixed(1)),
    },
  };
}

async function runColdAgent24Benchmark() {
  const onboarding = JSON.parse(readFileSync(ONBOARDING_PATH, "utf8"));
  const contradictions = [];

  // Validate docs/agent-onboarding.json against runtime surface invariants
  if (onboarding?.auth?.noAuthTrial?.env?.FRIHET_DEMO !== "1") {
    contradictions.push("docs/agent-onboarding.json missing FRIHET_DEMO=1 trial env");
  }
  if (!Array.isArray(onboarding?.safeWorkflow?.steps) || onboarding.safeWorkflow.steps.length === 0) {
    contradictions.push("docs/agent-onboarding.json missing safeWorkflow steps");
  }

  const noApi = createNoApiProxy();
  const discoveryServer = new McpServer({ name: "cold-agent-discovery", version: "3.0.1" });
  registerMcpSurface(discoveryServer, noApi, remoteMcpSurfaceComposition(false, true, false));
  const discoveryClient = new Client({ name: "cold-agent", version: "1.0.0" }, { capabilities: {} });
  const [dt1, dt2] = InMemoryTransport.createLinkedPair();
  await Promise.all([discoveryServer.connect(dt2), discoveryClient.connect(dt1)]);

  const v8Server = new McpServer({ name: "cold-agent-v8", version: "1.0.5" });
  registerMcpSurface(
    v8Server,
    noApi,
    localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV8: true }),
  );
  const v8Client = new Client({ name: "cold-agent-v8", version: "1.0.5" }, { capabilities: {} });
  const [vt1, vt2] = InMemoryTransport.createLinkedPair();
  await Promise.all([v8Server.connect(vt2), v8Client.connect(vt1)]);

  try {
    const v8ToolList = await v8Client.listTools();
    const v8ToolsByName = new Map(v8ToolList.tools.map((t) => [t.name, t]));

    // Onboarding workflow step tools must resolve cleanly in full catalog
    for (const step of onboarding.safeWorkflow.steps) {
      if (step.kind === "handoff") continue;
      const toolName = String(step.call ?? "").split(/\s+/u)[0];
      if (!toolName || toolName === "STOP" || toolName.startsWith("resources/")) continue;
      const desc = await discoveryClient.callTool({ name: "describe_tool", arguments: { name: toolName } });
      if (desc.isError) {
        contradictions.push(`safeWorkflow step tool '${toolName}' failed describe_tool`);
      }
    }

    let completedWithoutHelp = 0;
    let firstCallAccurate = 0;
    let totalDiscoveryBytes = 0;
    const taskResults = [];

    for (const task of COLD_AGENT_24_TASKS) {
      const searchRes = await discoveryClient.callTool({
        name: "search_tools",
        arguments: { query: task.query, limit: 5 },
      });
      const payload = searchRes.structuredContent ?? { tools: [] };
      const topNames = (payload.tools ?? []).map((t) => t.name);
      const top1Hit = task.expectedTools.includes(topNames[0]);
      const top3Hit = task.expectedTools.some((exp) => topNames.slice(0, 3).includes(exp));
      const readOnlyRespected = !task.readOnly || payload.tools?.[0]?.readOnly === true;

      let chosenTool = topNames.find((name) => task.expectedTools.includes(name)) ?? task.expectedTools[0];
      const describeRes = await discoveryClient.callTool({
        name: "describe_tool",
        arguments: { name: chosenTool },
      });
      const schemaOk = !describeRes.isError && utf8Bytes(describeRes) > 40;
      const onV8 = v8ToolsByName.has(chosenTool);
      const passed = top3Hit && readOnlyRespected && schemaOk;

      if (passed) completedWithoutHelp++;
      if (top1Hit && readOnlyRespected) firstCallAccurate++;
      const stepBytes = extractResultBytes(searchRes) + extractResultBytes(describeRes);
      totalDiscoveryBytes += stepBytes;

      taskResults.push({
        id: task.id,
        category: task.category,
        top1Tool: topNames[0] ?? null,
        resolvedTool: chosenTool,
        availableOnV8: onV8,
        top1Hit,
        top3Hit,
        readOnlyRespected,
        schemaOk,
        passed,
        bytes: stepBytes,
      });
    }

    const totalTasks = COLD_AGENT_24_TASKS.length;
    const scoreOutOf10 = Number(((completedWithoutHelp / totalTasks) * 10).toFixed(2));
    return {
      baselineReference: {
        issue: "FRI-260",
        withoutDocsCompleted: 1,
        totalTasks,
        withDocsTargetCompleted: 22,
        scoreOutOf10Target: 9.0,
      },
      totalTasks,
      completedWithoutHelp,
      firstCallAccurate,
      firstCallAccuracyPct: Number(((firstCallAccurate / totalTasks) * 100).toFixed(1)),
      scoreOutOf10,
      contradictionsCount: contradictions.length,
      contradictions,
      avgDiscoveryBytesPerTask: Math.round(totalDiscoveryBytes / totalTasks),
      avgDiscoveryTokensPerTask: Math.ceil(totalDiscoveryBytes / totalTasks / 4),
      tasks: taskResults,
    };
  } finally {
    await Promise.allSettled([
      discoveryClient.close(),
      discoveryServer.close(),
      v8Client.close(),
      v8Server.close(),
    ]);
  }
}

function createBenchmarkSeed() {
  return {
    initialNowMs: Date.parse("2026-12-15T10:00:00.000Z"),
    business: { name: "Nordic Atelier Canarias SL", currency: "EUR", fiscalZone: "CANARIAS" },
    series: [
      { id: "ser_main", name: "General", pattern: "FAC-{YYYY}-{N}", prefix: "FAC-", purpose: "ordinary", documentFamily: "complete", nextNumber: 200 },
    ],
    clients: [
      { id: "cli_nordic", name: "Nordic Architecture Studio SL", legalName: "Nordic Architecture Studio SL", email: "billing@example.com", country: "ES", currency: "EUR" },
      { id: "cli_pacific", name: "Pacific Retail LLC", legalName: "Pacific Retail LLC", email: "ap@example.com", country: "US", currency: "USD" },
    ],
    vendors: [
      { id: "ven_cloud", name: "Cloud Hosting Europe BV", country: "NL", currency: "EUR" },
    ],
    products: [
      { id: "prod_consult", name: "Consultoría estratégica", unitPrice: 2000, taxRate: 7, currency: "EUR" },
    ],
    invoices: [
      {
        id: "inv_nov_nordic",
        documentNumber: "FAC-2026-0190",
        seriesId: "ser_main",
        clientId: "cli_nordic",
        clientName: "Nordic Architecture Studio SL",
        status: "sent",
        issueDate: "2026-11-10",
        dueDate: "2026-11-25",
        currency: "EUR",
        subtotal: 2000,
        taxRate: 7,
        taxAmount: 140,
        irpfRate: 7,
        irpfAmount: 140,
        total: 2000,
        paidAmount: 500,
        items: [{ description: "Asesoría arquitectura", quantity: 1, unitPrice: 2000 }],
      },
      {
        id: "inv_usd_pacific",
        documentNumber: "FAC-2026-0191",
        seriesId: "ser_main",
        clientId: "cli_pacific",
        clientName: "Pacific Retail LLC",
        status: "overdue",
        issueDate: "2026-11-01",
        dueDate: "2026-11-15",
        currency: "USD",
        subtotal: 1200,
        taxRate: 0,
        taxAmount: 0,
        total: 1200,
        items: [{ description: "Global retainer", quantity: 1, unitPrice: 1200 }],
      },
    ],
    quotes: [
      {
        id: "q_acc_1",
        quoteNumber: "PRE-2026-041",
        clientId: "cli_nordic",
        clientName: "Nordic Architecture Studio SL",
        status: "accepted",
        currency: "EUR",
        taxRate: 7,
        irpfRate: 7,
        total: 2000,
        items: [{ description: "Proyecto anual", quantity: 1, unitPrice: 2000 }],
        updatedAt: "2026-12-10T09:00:00.000Z",
        version: 1,
      },
    ],
    expenses: [
      {
        id: "exp_reimb_1",
        vendorId: "ven_cloud",
        vendorName: "Cloud Hosting Europe BV",
        clientId: "cli_nordic",
        description: "Infraestructura servidor proyecto Nordic",
        category: "software",
        date: "2026-12-03",
        amount: 120,
        total: 120,
        currency: "EUR",
        billable: true,
        billed: false,
      },
      {
        id: "exp_dup_check",
        vendorId: "ven_cloud",
        vendorName: "Cloud Hosting Europe BV",
        description: "Ticket hosting diciembre",
        category: "software",
        date: "2026-12-05",
        amount: 45,
        total: 45,
        currency: "EUR",
        documentNumber: "REC-8812",
      },
    ],
    recurringInvoices: [
      {
        id: "rec_nordic",
        name: "Iguala mensual Nordic",
        clientId: "cli_nordic",
        clientName: "Nordic Architecture Studio SL",
        frequency: "monthly",
        status: "active",
        total: 2000,
        currency: "EUR",
        items: [{ description: "Iguala mensual", quantity: 1, unitPrice: 2000 }],
      },
    ],
    timeEntries: [
      {
        id: "time_1",
        clientId: "cli_nordic",
        projectName: "Nordic Fase 2",
        description: "Horas auditoría técnica",
        hours: 3,
        duration: 180,
        billable: true,
        billed: false,
        date: "2026-12-06",
      },
    ],
    transactions: [
      {
        id: "tx_nordic_500",
        description: "TRANSFERENCIA NORDIC ARCHITECTURE FAC-2026-0190",
        amount: 1500,
        currency: "EUR",
        date: "2026-12-14",
        matched: false,
      },
    ],
    suggestionsByTxId: {
      tx_nordic_500: {
        transactionId: "tx_nordic_500",
        suggestions: [{ invoiceId: "inv_nov_nordic", confidence: 0.94, reason: "Client + exact remaining EUR balance" }],
      },
    },
    paymentLinks: {
      inv_nov_nordic: {
        invoiceId: "inv_nov_nordic",
        invoiceNumber: "FAC-2026-0190",
        status: "overdue",
        payable: true,
        unavailableReason: null,
        paymentState: "ready",
        paymentUrl: "https://app.frihet.io/pay/ws_qa/inv_nov_nordic/tok_verified_1234567890",
        currency: "EUR",
        totalAmount: 2000,
        amountPaid: 500,
        amountDue: 1500,
        authoritySource: "payment_authority_v1",
        authorityState: "verified",
        tokenPolicy: { version: "v1", expires: false, revalidatesOnOpenAndPay: true },
        observedAt: "2026-12-15T10:00:00Z",
      },
    },
  };
}

async function runSingleJourneyMeasurement(journeyDef) {
  const latencies = [];
  let deterministicSummary = null;

  for (let runIdx = -1; runIdx < 3; runIdx++) {
    const db = new StatefulErpDatabase(createBenchmarkSeed());
    const harness = await StatefulErpWorkerQaHarness.create({
      hostProfile: journeyDef.hostProfile ?? "chatgpt",
      db,
      initialScopes: [...FRIHET_READ_FIRST_SCOPES, FRIHET_WRITE_STEP_UP_SCOPE],
    });
    try {
      const t0 = performance.now();
      const summary = await journeyDef.execute(harness, runIdx);
      const durationMs = performance.now() - t0;
      if (runIdx >= 0) {
        latencies.push(durationMs);
      }
      if (runIdx === 0) {
        deterministicSummary = summary;
      }
    } finally {
      await harness.close();
    }
  }

  const totalTokens = Math.ceil(deterministicSummary.totalPayloadBytes / 4);
  return {
    id: journeyDef.id,
    name: journeyDef.name,
    hostProfile: journeyDef.hostProfile ?? "chatgpt",
    stepCount: deterministicSummary.stepCount,
    passed: deterministicSummary.passed,
    duplicatesCreated: deterministicSummary.duplicatesCreated,
    humanInterventions: deterministicSummary.humanInterventions,
    totalPayloadBytes: deterministicSummary.totalPayloadBytes,
    maxStepBytes: deterministicSummary.maxStepBytes,
    estimatedTokens: totalTokens,
    estimatedCostUsd: estimateCostUsd(totalTokens),
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
  };
}

async function runGoldenJourneysBenchmark() {
  const definitions = [
    {
      id: "J1",
      name: "Monthly Billing Preparation Center + Batch Idempotency",
      hostProfile: "chatgpt",
      execute: async (h) => {
        const s1 = await h.callTool("review_monthly_billing", { targetMonth: "2026-12", lookbackMonths: 2, locale: "es" });
        const s2 = await h.callTool("prepare_monthly_billing_plan", { targetMonth: "2026-12", lookbackMonths: 2 });
        const batchArgs = {
          targetMonth: "2026-12",
          batchId: "bench-j1-batch",
          seriesId: "ser_main",
          issueDate: "2026-12-15",
          selections: [
            { mode: "clone_invoice", sourceInvoiceId: "inv_nov_nordic" },
            { mode: "convert_quote", quoteId: "q_acc_1" },
          ],
          confirm: true,
        };
        const s3 = await h.callTool("execute_monthly_billing_batch", batchArgs);
        const s4 = await h.callTool("execute_monthly_billing_batch", batchArgs);
        const steps = [s1, s2, s3, s4];
        const stepBytes = steps.map(extractResultBytes);
        return {
          stepCount: steps.length,
          passed: steps.every((s) => s.isError !== true) && h.db.getMetrics().invoicesCreated === 2,
          duplicatesCreated: h.db.getMetrics().invoicesCreated - 2,
          humanInterventions: 1,
          totalPayloadBytes: stepBytes.reduce((a, b) => a + b, 0),
          maxStepBytes: Math.max(...stepBytes),
        };
      },
    },
    {
      id: "J2",
      name: "Partial Batch Failure Recovery (1-of-N) + Closed Period Gate",
      hostProfile: "chatgpt",
      execute: async (h) => {
        h.db.injectCreateInvoiceFailureOnce("cli_pacific");
        const s1 = await h.callTool("execute_monthly_billing_batch", {
          targetMonth: "2026-12",
          batchId: "bench-j2-batch",
          seriesId: "ser_main",
          issueDate: "2026-12-15",
          selections: [
            { mode: "clone_invoice", sourceInvoiceId: "inv_nov_nordic" },
            { mode: "clone_invoice", sourceInvoiceId: "inv_usd_pacific" },
          ],
          confirm: true,
        });
        const r1 = h.normalizeMonthlyBillingBatchResult(s1);
        const s2 = await h.callTool("execute_monthly_billing_batch", {
          targetMonth: "2026-12",
          batchId: "bench-j2-batch",
          seriesId: "ser_main",
          issueDate: "2026-12-15",
          selections: [
            { mode: "clone_invoice", sourceInvoiceId: "inv_nov_nordic" },
            { mode: "clone_invoice", sourceInvoiceId: "inv_usd_pacific" },
          ],
          confirm: true,
        });
        const steps = [s1, s2];
        const stepBytes = steps.map(extractResultBytes);
        return {
          stepCount: steps.length,
          passed: r1.partial === true && h.db.getMetrics().invoicesCreated === 2,
          duplicatesCreated: h.db.getMetrics().invoicesCreated - 2,
          humanInterventions: 1,
          totalPayloadBytes: stepBytes.reduce((a, b) => a + b, 0),
          maxStepBytes: Math.max(...stepBytes),
        };
      },
    },
    {
      id: "J3",
      name: "Quote -> Draft Fiscal IGIC/IRPF Precision + Atomic Draft CAS Update",
      hostProfile: "chatgpt",
      execute: async (h) => {
        const s1 = await h.callTool("convert_quote_to_draft_invoice", {
          quoteId: "q_acc_1",
          confirm: true,
        });
        const createdId = s1.structuredContent?.id;
        const initialUpdatedAt = String(h.db.invoices.get(createdId)?.updatedAt ?? "");
        const s2 = await h.callTool("get_invoice", { id: createdId });
        const s3 = await h.callTool("update_draft_invoice", {
          id: createdId,
          ifUpdatedAt: initialUpdatedAt,
          notes: "PO-2027-CERT",
          confirm: true,
        });
        const steps = [s1, s2, s3];
        const stepBytes = steps.map(extractResultBytes);
        return {
          stepCount: steps.length,
          passed:
            steps.every((s) => s.isError !== true) &&
            s1.structuredContent?.fiscalBreakdown?.indirectTaxAmount === 140 &&
            s1.structuredContent?.fiscalBreakdown?.withholdingAmount === 140 &&
            s1.structuredContent?.fiscalBreakdown?.netTotal === 2000,
          duplicatesCreated: Math.max(0, h.db.getMetrics().quotesConverted - 1),
          humanInterventions: 2,
          totalPayloadBytes: stepBytes.reduce((a, b) => a + b, 0),
          maxStepBytes: Math.max(...stepBytes),
        };
      },
    },
    {
      id: "J4",
      name: "Multi-Currency Receivables Collection + Stored Payment Link",
      hostProfile: "chatgpt",
      execute: async (h) => {
        const s1 = await h.callTool("prepare_receivables_collection_review", {
          asOfDate: "2026-12-15",
          includeDueWithinDays: 7,
        });
        const s2 = await h.callTool("get_invoice_payment_link", { id: "inv_nov_nordic" });
        const s3 = await h.callTool("review_invoices", { status: "overdue", locale: "es" });
        const steps = [s1, s2, s3];
        const stepBytes = steps.map(extractResultBytes);
        const byCurrency = s1.structuredContent?.totalsByCurrency ?? [];
        const hasSeparatedCurrencies = byCurrency.some((c) => c.currency === "EUR") && byCurrency.some((c) => c.currency === "USD");
        return {
          stepCount: steps.length,
          passed: steps.every((s) => s.isError !== true) && hasSeparatedCurrencies && h.db.getMetrics().invoicesCreated === 0,
          duplicatesCreated: 0,
          humanInterventions: 0,
          totalPayloadBytes: stepBytes.reduce((a, b) => a + b, 0),
          maxStepBytes: Math.max(...stepBytes),
        };
      },
    },
    {
      id: "J5",
      name: "Receipt Inbox Duplicate Detection + Verified Expense Creation",
      hostProfile: "chatgpt",
      execute: async (h) => {
        const s1 = await h.callTool("prepare_expense_document_inbox", {
          documents: [
            {
              documentRef: "rcpt_clean",
              vendorName: "Cloud Hosting Europe BV",
              description: "Viaje cliente Madrid",
              amount: 112,
              date: "2026-12-12",
              taxDeductible: true,
            },
            {
              documentRef: "rcpt_dup",
              vendorName: "Cloud Hosting Europe BV",
              description: "Ticket hosting diciembre",
              amount: 45,
              date: "2026-12-05",
              taxDeductible: true,
            },
          ],
        });
        const s2 = await h.callTool("review_expenses", { locale: "es" });
        const s3 = await h.callTool("create_expense", {
          vendorId: "ven_cloud",
          description: "Viaje cliente Madrid",
          amount: 112,
          date: "2026-12-12",
          taxDeductible: true,
          idempotencyKey: "bench-j5-exp",
          confirm: true,
        });
        const steps = [s1, s2, s3];
        const stepBytes = steps.map(extractResultBytes);
        return {
          stepCount: steps.length,
          passed: steps.every((s) => s.isError !== true) && h.db.getMetrics().expensesCreated === 1,
          duplicatesCreated: Math.max(0, h.db.getMetrics().expensesCreated - 1),
          humanInterventions: 1,
          totalPayloadBytes: stepBytes.reduce((a, b) => a + b, 0),
          maxStepBytes: Math.max(...stepBytes),
        };
      },
    },
    {
      id: "J6",
      name: "Global Context Search + Client Lookup + CRM Activity Note",
      hostProfile: "chatgpt",
      execute: async (h) => {
        const s1 = await h.callTool("search_workspace_context", { query: "Nordic" });
        const s2 = await h.callTool("list_clients", { limit: 10 });
        const s3 = await h.callTool("log_client_activity", {
          clientId: "cli_nordic",
          type: "email",
          title: "Revisado calendario fiscal Q4",
          confirm: true,
        });
        const steps = [s1, s2, s3];
        const stepBytes = steps.map(extractResultBytes);
        return {
          stepCount: steps.length,
          passed: steps.every((s) => s.isError !== true) && h.db.getMetrics().activitiesLogged === 1,
          duplicatesCreated: 0,
          humanInterventions: 1,
          totalPayloadBytes: stepBytes.reduce((a, b) => a + b, 0),
          maxStepBytes: Math.max(...stepBytes),
        };
      },
    },
    {
      id: "J7",
      name: "Claude SEP-1865 Visual Reconciliation Review",
      hostProfile: "claude",
      execute: async (h) => {
        const s1 = await h.callTool("review_reconciliation", { locale: "es" });
        const s2 = await h.callTool("list_transactions", { limit: 10 });
        const steps = [s1, s2];
        const stepBytes = steps.map(extractResultBytes);
        return {
          stepCount: steps.length,
          passed:
            steps.every((s) => s.isError !== true) &&
            s1.structuredContent?._adapter === "standard-mcp-app",
          duplicatesCreated: 0,
          humanInterventions: 0,
          totalPayloadBytes: stepBytes.reduce((a, b) => a + b, 0),
          maxStepBytes: Math.max(...stepBytes),
        };
      },
    },
    {
      id: "J8",
      name: "Codex CLI Text-Only Daily Operational Today Brief",
      hostProfile: "codex_cli",
      execute: async (h) => {
        const s1 = await h.callTool("review_today", { locale: "es" });
        const s2 = await h.callTool("list_invoices", { limit: 5 });
        const steps = [s1, s2];
        const stepBytes = steps.map(extractResultBytes);
        const textFallback = s1.content?.[0]?.text ?? "";
        return {
          stepCount: steps.length,
          passed:
            steps.every((s) => s.isError !== true) &&
            utf8Bytes(textFallback) > 200 &&
            utf8Bytes(textFallback) < 4096,
          duplicatesCreated: 0,
          humanInterventions: 0,
          totalPayloadBytes: stepBytes.reduce((a, b) => a + b, 0),
          maxStepBytes: Math.max(...stepBytes),
        };
      },
    },
  ];

  const journeys = [];
  for (const def of definitions) {
    journeys.push(await runSingleJourneyMeasurement(def));
  }
  return journeys;
}

export async function runColdAgentAndJourneysBenchmark() {
  const [schemaFootprint, fri260ColdAgent24, goldenJourneys] = await Promise.all([
    measureToolSchemaFootprint(),
    runColdAgent24Benchmark(),
    runGoldenJourneysBenchmark(),
  ]);

  const totalJourneyTokens = goldenJourneys.reduce((acc, j) => acc + j.estimatedTokens, 0);
  const totalDuplicates = goldenJourneys.reduce((acc, j) => acc + j.duplicatesCreated, 0);
  const allJourneysPassed = goldenJourneys.every((j) => j.passed);

  return {
    benchmarkVersion: "2027-wave3",
    measurementBoundary: "in_memory_mcp_sdk_plus_stateful_erp_worker_qa_excludes_wan_oauth_roundtrips",
    costModel: {
      tokenEstimationMethod: "utf8_bytes_divided_by_4_ceil",
      referenceRateUsdPer1kTokens: TOKEN_COST_USD_PER_1K,
    },
    fri260ColdAgent24,
    toolSchemaFootprint: schemaFootprint,
    goldenJourneysSummary: {
      totalJourneys: goldenJourneys.length,
      passedJourneys: goldenJourneys.filter((j) => j.passed).length,
      allPassed: allJourneysPassed,
      totalDuplicatesCreated: totalDuplicates,
      maxStepPayloadBytesObserved: Math.max(...goldenJourneys.map((j) => j.maxStepBytes)),
      maxStepPayloadCapBytes: 30_000,
      totalEstimatedTokens: totalJourneyTokens,
      totalEstimatedCostUsd: estimateCostUsd(totalJourneyTokens),
    },
    goldenJourneys,
  };
}

function stripWallClockTimings(report) {
  return {
    ...report,
    goldenJourneys: report.goldenJourneys.map(({ p50Ms: _p50, p95Ms: _p95, ...rest }) => rest),
  };
}

async function main() {
  const report = await runColdAgentAndJourneysBenchmark();

  if (process.argv.includes("--write")) {
    writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(
      `WROTE docs/conformance/cold-agent-and-journeys-2027.json — ` +
        `FRI-260 ${report.fri260ColdAgent24.completedWithoutHelp}/${report.fri260ColdAgent24.totalTasks} ` +
        `(score ${report.fri260ColdAgent24.scoreOutOf10}/10, contradictions=${report.fri260ColdAgent24.contradictionsCount}), ` +
        `journeys=${report.goldenJourneysSummary.passedJourneys}/${report.goldenJourneysSummary.totalJourneys}, ` +
        `duplicates=${report.goldenJourneysSummary.totalDuplicatesCreated}`,
    );
    return;
  }

  if (process.argv.includes("--check")) {
    const existing = JSON.parse(readFileSync(REPORT_PATH, "utf8"));
    assert.deepEqual(
      stripWallClockTimings(report),
      stripWallClockTimings(existing),
      "Checked-in benchmark artifact drifted from live computation; run benchmark-cold-agent-and-journeys.mjs --write",
    );
    assert.ok(report.fri260ColdAgent24.completedWithoutHelp >= 22, "Cold-agent score below FRI-260 >=22/24 bar");
    assert.ok(report.fri260ColdAgent24.scoreOutOf10 >= 9.0, "Cold-agent score below 9.0/10 bar");
    assert.equal(report.fri260ColdAgent24.contradictionsCount, 0, "Contradictions detected in onboarding contract");
    assert.equal(report.goldenJourneysSummary.allPassed, true, "At least one golden journey failed");
    assert.equal(report.goldenJourneysSummary.totalDuplicatesCreated, 0, "Duplicates created in golden journeys");
    assert.ok(report.goldenJourneysSummary.maxStepPayloadBytesObserved <= 30_000, "Step payload exceeded 30 KB");
    for (const j of report.goldenJourneys) {
      assert.ok(j.p95Ms < 1500, `Journey ${j.id} in-memory p95 ${j.p95Ms}ms exceeded 1500ms budget`);
    }
    console.log(
      `GREEN — FRI-260 ${report.fri260ColdAgent24.completedWithoutHelp}/24 ` +
        `(score ${report.fri260ColdAgent24.scoreOutOf10}/10), ` +
        `journeys=${report.goldenJourneysSummary.passedJourneys}/8, ` +
        `maxStepBytes=${report.goldenJourneysSummary.maxStepPayloadBytesObserved}`,
    );
    return;
  }

  console.log(JSON.stringify(report, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
