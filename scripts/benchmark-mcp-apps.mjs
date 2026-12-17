#!/usr/bin/env node
/**
 * Reproducible MCP Apps benchmark & OpenAI Dec 15, 2026 widget-origin readiness receipt.
 *
 * Measures local InMemoryTransport simulation latency (cold TTFU & warm p50/p95),
 * deterministic HTML artifact SHA-256 + byte sizes, `bytes/4` token estimates,
 * ChatGPT bounded payload savings vs raw `list_invoices(10)`, VM bridge invariants,
 * and Dec 15 widget-origin compliance across all 5 surfaces.
 *
 * Deliberately excludes network/OAuth roundtrips (reported separately from live E2E).
 */

import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import vm from "node:vm";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { DemoFrihetClient } from "../dist/demo-client.js";
import { computeMcpAppHtmlSha256 } from "../dist/mcp-apps/html-shell.js";
import { MCP_APP_EXTENSION_ID, MCP_APP_MIME_TYPE } from "../dist/mcp-apps/negotiation.js";
import {
  auditMcpAppWidgetOriginReadiness,
  computeOpenAiGeneratedWidgetOrigin,
} from "../dist/mcp-apps/widget-origin.js";
import { localMcpSurfaceComposition, registerMcpSurface } from "../dist/server-composition.js";

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(3));
}

function makeMock10InvoicesClient(writes) {
  const invoices10 = Array.from({ length: 10 }, (_, idx) => ({
    id: `inv_bench_${String(idx + 1).padStart(3, "0")}`,
    documentNumber: `F2026-${String(idx + 1).padStart(4, "0")}`,
    seriesId: "main",
    clientId: `cli_${idx + 1}`,
    clientName: `Cliente Sintetico ${idx + 1} SL`,
    status: idx < 2 ? "overdue" : idx < 6 ? "sent" : "paid",
    currency: "EUR",
    issueDate: "2026-11-01",
    dueDate: "2026-11-15",
    subtotal: 2000 + idx * 100,
    taxRate: 7,
    taxAmount: Math.round((2000 + idx * 100) * 7) / 100,
    irpfRate: 7,
    irpfAmount: Math.round((2000 + idx * 100) * 7) / 100,
    total: 2000 + idx * 100,
    notes: "Fixture sintetica multi-linea para benchmark de payload MCP Apps.",
    items: [
      { description: "Servicios profesionales", quantity: 1, unitPrice: 2000 + idx * 100 },
    ],
  }));

  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (typeof prop !== "string" || ["then", "isDemoClient", "constructor"].includes(prop)) {
          return undefined;
        }
        if (
          prop.startsWith("create") ||
          prop.startsWith("update") ||
          prop.startsWith("delete") ||
          prop.startsWith("issue") ||
          prop.startsWith("send") ||
          prop.startsWith("mark") ||
          prop.startsWith("apply") ||
          prop.startsWith("refund") ||
          prop === "matchTransactionToInvoice" ||
          prop === "categorizeTransaction"
        ) {
          return () => {
            writes.push(prop);
            throw new Error(`Unexpected write: ${prop}`);
          };
        }
        if (prop === "getBusinessContext") {
          return async () => ({ business: { name: "Frihet Bench SL", currency: "EUR", fiscalZone: "CANARIAS" } });
        }
        if (prop === "listInvoices") {
          return async (p) => {
            const limit = p?.limit ?? 10;
            const offset = p?.offset ?? 0;
            return { data: invoices10.slice(offset, offset + limit), total: invoices10.length, limit, offset };
          };
        }
        return async () => ({ data: [], total: 0, limit: 10, offset: 0 });
      },
    },
  );
}

async function connectSession(api, clientName, uiCapable) {
  const server = new McpServer({ name: "frihet-mcp-bench", version: "3.0.1" });
  registerMcpSurface(
    server,
    api,
    localMcpSurfaceComposition(false, false, false, false, false, { mcpAppsMode: true }),
  );
  const client = new Client(
    { name: clientName, version: "1.0.0" },
    uiCapable
      ? { capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } } }
      : { capabilities: {} },
  );
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const t0 = performance.now();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const connectMs = performance.now() - t0;
  return {
    client,
    connectMs,
    close: () => Promise.allSettled([client.close(), server.close()]),
  };
}

async function runBridgeVmCheck(html, structuredModel) {
  const match = html.match(/<script>([\s\S]*?)<\/script>/u);
  if (!match || !match[1]) throw new Error("Missing inline script");

  const listeners = new Map();
  const posted = [];
  const docAttrs = {};
  const rowHandlers = [];

  const makeEl = (id = "") => {
    const elListeners = new Map();
    return {
      id,
      textContent: "",
      _innerHTML: "",
      set innerHTML(val) {
        this._innerHTML = val;
        if (id === "table-region") {
          rowHandlers.length = 0;
          const trMatches = val.match(/<tr\b/gu) || [];
          for (let i = 0; i < trMatches.length; i++) {
            const trMap = new Map();
            rowHandlers.push({
              setAttribute: () => {},
              focus: () => {},
              addEventListener: (ev, fn) => {
                const l = trMap.get(ev) ?? [];
                l.push(fn);
                trMap.set(ev, l);
              },
              triggerKey: (key) => {
                for (const fn of trMap.get("keydown") ?? []) fn({ key, preventDefault: () => {} });
              },
            });
          }
        }
      },
      get innerHTML() {
        return this._innerHTML;
      },
      hidden: false,
      disabled: false,
      style: { setProperty: () => {} },
      setAttribute: () => {},
      removeAttribute: () => {},
      addEventListener: (ev, fn) => {
        const arr = elListeners.get(ev) ?? [];
        arr.push(fn);
        elListeners.set(ev, arr);
      },
      click: () => { for (const fn of elListeners.get("click") ?? []) fn(); },
      querySelectorAll: () => rowHandlers,
      focus: () => {},
    };
  };

  const els = new Map();
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, makeEl(id));
    return els.get(id);
  };
  const parentWin = { postMessage: (msg) => posted.push(msg) };
  const win = {
    parent: parentWin,
    addEventListener: (ev, fn) => {
      const arr = listeners.get(ev) ?? [];
      arr.push(fn);
      listeners.set(ev, arr);
    },
  };
  const doc = {
    documentElement: {
      lang: "es",
      scrollWidth: 375,
      setAttribute: (k, v) => { docAttrs[k] = v; },
      style: { setProperty: () => {} },
    },
    body: { scrollHeight: 480 },
    querySelector: () => makeEl(),
    querySelectorAll: () => rowHandlers,
    getElementById: getEl,
  };

  vm.runInNewContext(match[1], { window: win, document: doc, Intl, ResizeObserver: undefined });
  const dispatch = (data) => {
    for (const fn of listeners.get("message") ?? []) fn({ source: parentWin, data });
  };
  const initMsg = posted.find((m) => m.method === "ui/initialize");
  dispatch({ jsonrpc: "2.0", id: initMsg.id, result: { hostContext: { theme: "dark" } } });
  await Promise.resolve();
  const darkTheme = docAttrs["data-theme"];

  dispatch({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: "light" } });
  const lightTheme = docAttrs["data-theme"];

  dispatch({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: structuredModel } });
  if (rowHandlers.length > 0) rowHandlers[0].triggerKey("Enter");
  getEl("btn-attach").click();
  await Promise.resolve();

  return {
    initializedSent: posted.some((m) => m.method === "ui/notifications/initialized"),
    darkTheme,
    lightTheme,
    sizeChangedCount: posted.filter((m) => m.method === "ui/notifications/size-changed").length,
    detailCallSent: posted.some((m) => m.method === "tools/call"),
    updateModelContextSent: posted.some((m) => m.method === "ui/update-model-context"),
    hasContainer375Rule: html.includes("@container frihet-table (max-width: 599px)"),
    hasLightDarkMeta: html.includes('<meta name="color-scheme" content="light dark">'),
  };
}

async function main() {
  const demo = new DemoFrihetClient();
  const encoder = new TextEncoder();
  const scheme = "https://";

  const widgetOrigins = {
    openaiReviewedV6: {
      mcpServerUrl: `${scheme}openai-mcp.frihet.io/mcp`,
      generatedOrigin: await computeOpenAiGeneratedWidgetOrigin(`${scheme}openai-mcp.frihet.io/mcp`),
      v6WidgetCount: 0,
      status: "N/A (v6 exposes zero widgets; unaffected by Dec 15, 2026 widget-origin cutover)",
    },
    generalMcpEndpoint: {
      mcpServerUrl: `${scheme}mcp.frihet.io/mcp`,
      generatedOrigin: await computeOpenAiGeneratedWidgetOrigin(`${scheme}mcp.frihet.io/mcp`),
    },
  };

  const receipt = {
    measurementBoundary: "local_in_memory_sdk_simulation_plus_vm_dom_excludes_oauth_and_wan_network",
    tokenEstimationMethod: "utf8_bytes_divided_by_4_ceil",
    resources: {},
    widgetOriginAudit: widgetOrigins,
    demoSimulation: {},
    comparison10Invoices: {},
    domBridgeCheck: {},
  };

  const sessionUi = await connectSession(demo, "Antigravity", true);
  const resourceUris = [
    "ui://frihet/today-summary.html",
    "ui://frihet/monthly-billing-review.html",
    "ui://frihet/invoice-review.html",
    "ui://frihet/reconciliation-review.html",
    "ui://frihet/expense-review.html",
  ];
  let sampleTodayModel = null;
  let sampleTodayHtml = "";
  try {
    const listedResources = await sessionUi.client.listResources();
    for (const uri of resourceUris) {
      const readRes = await sessionUi.client.readResource({ uri });
      const content = readRes.contents[0] ?? {};
      const html = content.text ?? "";
      const resourceEntry = listedResources.resources.find((r) => r.uri === uri);
      const originAudit = auditMcpAppWidgetOriginReadiness(html, resourceEntry?._meta);
      receipt.resources[uri] = {
        bytes: encoder.encode(html).byteLength,
        sha256: await computeMcpAppHtmlSha256(html),
        widgetOriginCompatible: originAudit.compatible,
        issues: originAudit.issues,
      };
      if (uri === "ui://frihet/today-summary.html") sampleTodayHtml = html;
    }

    for (const toolName of [
      "review_today",
      "review_monthly_billing",
      "review_invoices",
      "review_reconciliation",
      "review_expenses",
    ]) {
      const toolArgs = toolName === "review_monthly_billing" ? { targetMonth: "2026-12", locale: "es" } : { locale: "es" };
      const coldSession = await connectSession(demo, "Antigravity", true);
      const tStart = performance.now();
      const firstCall = await coldSession.client.callTool({ name: toolName, arguments: toolArgs });
      const coldSimMs = Number((coldSession.connectMs + (performance.now() - tStart)).toFixed(3));
      if (toolName === "review_today") sampleTodayModel = firstCall.structuredContent;
      await coldSession.close();

      const cliSession = await connectSession(demo, "claude-code", false);
      const tCliStart = performance.now();
      const cliCall = await cliSession.client.callTool({ name: toolName, arguments: toolArgs });
      const cliSimMs = Number((cliSession.connectMs + (performance.now() - tCliStart)).toFixed(3));
      await cliSession.close();

      const warmLatencies = [];
      for (let i = 0; i < 15; i++) {
        const w0 = performance.now();
        await sessionUi.client.callTool({ name: toolName, arguments: toolArgs });
        warmLatencies.push(performance.now() - w0);
      }

      const textFallback = firstCall.content?.[0]?.text ?? "";
      const structuredJson = JSON.stringify(firstCall.structuredContent ?? {});
      const textBytes = encoder.encode(textFallback).byteLength;
      const structuredBytes = encoder.encode(structuredJson).byteLength;
      const cliText = cliCall.content?.[0]?.text ?? "";

      receipt.demoSimulation[toolName] = {
        uiColdInMemoryMs: coldSimMs,
        cliColdInMemoryMs: cliSimMs,
        warmP50Ms: percentile(warmLatencies, 50),
        warmP95Ms: percentile(warmLatencies, 95),
        uiTextBytes: textBytes,
        uiStructuredBytes: structuredBytes,
        estimatedTokensBytesOver4: Math.ceil((textBytes + structuredBytes) / 4),
        cliTextBytes: encoder.encode(cliText).byteLength,
      };
    }
  } finally {
    await sessionUi.close();
  }

  receipt.domBridgeCheck = await runBridgeVmCheck(sampleTodayHtml, sampleTodayModel);

  const writes = [];
  const mock10Client = makeMock10InvoicesClient(writes);
  const profiles = [
    ["raw_list_invoices_10", "claude-code", false, "list_invoices", { limit: 10 }],
    ["antigravity-host", "Antigravity", true, "review_invoices", { limit: 10, locale: "es" }],
    ["chatgpt-bounded", "ChatGPT", true, "review_invoices", { limit: 10, locale: "es" }],
    ["text-only", "claude-code", false, "review_invoices", { limit: 10, locale: "es" }],
  ];
  for (const [label, clientName, uiCapable, toolName, args] of profiles) {
    const sess = await connectSession(mock10Client, clientName, uiCapable);
    try {
      const t0 = performance.now();
      const res = await sess.client.callTool({ name: toolName, arguments: args });
      const callMs = Number((performance.now() - t0).toFixed(3));
      const text = res.content?.[0]?.text ?? "";
      const sc = res.structuredContent ? JSON.stringify(res.structuredContent) : "";
      const textBytes = encoder.encode(text).byteLength;
      const structuredBytes = encoder.encode(sc).byteLength;
      receipt.comparison10Invoices[label] = {
        callMs,
        textChars: text.length,
        textBytes,
        structuredChars: sc.length,
        structuredBytes,
        totalBytes: textBytes + structuredBytes,
        estimatedTokensBytesOver4: Math.ceil((textBytes + structuredBytes) / 4),
      };
    } finally {
      await sess.close();
    }
  }
  receipt.comparison10Invoices.historicalClaudeList10Chars = 13248;
  receipt.comparison10Invoices.mutationsExecuted = writes.length;

  const outPath = new URL("../docs/conformance/mcp-apps-benchmark.json", import.meta.url);
  if (process.argv.includes("--write")) {
    writeFileSync(outPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(receipt, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
