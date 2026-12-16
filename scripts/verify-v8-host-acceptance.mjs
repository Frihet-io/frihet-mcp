#!/usr/bin/env node
/**
 * 2027 Host Acceptance Verifier for OpenAI v8 candidate, Claude candidate, and Text-only Codex CLI.
 *
 * Exercises 3 isolated candidate host profiles over real `StdioClientTransport` child `dist/index.js`
 * processes routed via `scripts/qa-local-fetch-router.mjs` to a minimal localhost stateful QA REST
 * backend whose writes are counted (plus `#333` `claudeCandidateNext` runtime check because
 * `src/index.ts` keeps preview.5 frozen at stdio and exposes `#333` via `server-composition.ts`).
 *
 * Usage:
 *   node scripts/verify-v8-host-acceptance.mjs --write
 *   node scripts/verify-v8-host-acceptance.mjs --check
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import http from "node:http";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SCRIPT_DIR, "..");
const DIST_ENTRY = join(ROOT, "dist", "index.js");
const FETCH_ROUTER_PATH = join(ROOT, "scripts", "qa-local-fetch-router.mjs");
const ARTIFACT_PATH = join(ROOT, "docs", "conformance", "v8-host-acceptance-2027.json");
const V104_SUBMISSION_PATH = join(ROOT, "marketplace", "openai-1.0.4", "chatgpt-app-submission.json");

const QA_API_ORIGIN = "https://qa-sandbox.frihet.io";
const QA_API_URL = `${QA_API_ORIGIN}/v1`;
const VALID_API_KEY = "fri_qa_v8_live_001";
const EXPIRED_API_KEY = "fri_qa_expired_001";

const V8_MCP_APP_TOOLS = [
  "review_expenses",
  "review_invoices",
  "review_monthly_billing",
  "review_today",
];

const V8_MCP_APP_RESOURCES = [
  "ui://frihet/expense-review.html",
  "ui://frihet/invoice-review.html",
  "ui://frihet/monthly-billing-review.html",
  "ui://frihet/today-summary.html",
];

const ALL_6_INVOICE_STATUSES = ["draft", "sent", "partial", "overdue", "paid", "cancelled"];
const MAX_UI_HTML_BYTES = 47_500;

const EXPECTED_LIGHT_TOKENS = {
  "--frihet-ink": "#171717",
  "--frihet-paper": "#ffffff",
  "--frihet-canvas": "#f6f6f4",
  "--frihet-sunk": "#f3f3f0",
  "--frihet-hover": "#e9e9e5",
  "--frihet-hairline": "#ecece8",
  "--frihet-border": "#e6e6e1",
  "--frihet-text-2": "#6a6a66",
  "--frihet-text-3": "#74746f",
  "--frihet-danger": "#c8321f",
  "--frihet-danger-text": "#b42a18",
};

const EXPECTED_DARK_TOKENS = {
  "--frihet-ink": "#f2f2f0",
  "--frihet-paper": "#161615",
  "--frihet-canvas": "#0f0f0f",
  "--frihet-sunk": "#1c1c1a",
  "--frihet-hover": "#242422",
  "--frihet-hairline": "#262624",
  "--frihet-border": "#30302d",
  "--frihet-text-2": "#a3a39e",
  "--frihet-text-3": "#8e8e88",
  "--frihet-danger": "#ff6b57",
  "--frihet-danger-text": "#ff8370",
};

const SENSITIVE_SENTINELS = {
  taxId: "ESB87654321",
  iban: "ES9121000418450200051332",
  verifactuHash: "vf_hash_qa_sensitive_998877",
};

// Detects leaked i18n dotted key paths (e.g. `invoices.status.overdue`, `mcpApps.today.title`)
// while ignoring real domain names (`app.frihet.io`), `S.L.`, and decimal numbers.
const rawKeyPattern = /\b(?:mcpApps|common|invoices|expenses|today|billing|reconciliation|status|actions|errors|labels|ui)\.[a-z0-9_.-]+\b/iu;
const emojiPattern = /\p{Extended_Pictographic}/u;

function hexToRgb(hex) {
  const clean = hex.replace(/^#/u, "");
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100;
}

function buildCleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.startsWith("FRIHET_") || k.startsWith("LANGFUSE_")) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolveBody({});
        return;
      }
      try {
        resolveBody(JSON.parse(raw));
      } catch (err) {
        rejectBody(err);
      }
    });
    req.on("error", rejectBody);
  });
}

async function startStatefulQaBackend() {
  const state = {
    invoices: [
      {
        id: "inv_lumen_partial",
        documentNumber: "F-2026-0153",
        clientId: "cli_lumen",
        clientName: "Cafetería Lumen S.L.",
        status: "partial",
        issueDate: "2026-12-01",
        dueDate: "2026-12-30",
        subtotal: 1850,
        taxRate: 21,
        taxAmount: 388.5,
        irpfRate: 0,
        irpfAmount: 0,
        total: 2238.5,
        paidAmount: 1000,
        currency: "EUR",
        sendStatus: "send_unconfirmed",
        taxId: SENSITIVE_SENTINELS.taxId,
        iban: SENSITIVE_SENTINELS.iban,
        verifactuHash: SENSITIVE_SENTINELS.verifactuHash,
        items: [{ description: "Identidad visual y menú", quantity: 1, unitPrice: 1850 }],
      },
      {
        id: "inv_nordic_overdue",
        documentNumber: "F-2026-0140",
        clientId: "cli_nordic",
        clientName: "Nordic Dev AB",
        status: "overdue",
        issueDate: "2026-11-01",
        dueDate: "2026-11-20",
        subtotal: 1000,
        taxRate: 21,
        taxAmount: 210,
        irpfRate: 0,
        total: 1210,
        currency: "EUR",
        items: [{ description: "Arquitectura MCP", quantity: 1, unitPrice: 1000 }],
      },
      {
        id: "inv_draft_1",
        documentNumber: "F-DRAFT-12",
        clientId: "cli_acme",
        clientName: "Acme Studio S.L.",
        status: "draft",
        issueDate: "2026-12-10",
        dueDate: "2026-12-25",
        subtotal: 500,
        taxRate: 21,
        taxAmount: 105,
        irpfRate: 0,
        total: 605,
        currency: "EUR",
        notes: "Borrador inicial QA",
        updatedAt: "2026-12-10T10:00:00.000Z",
        items: [{ description: "Soporte mensual", quantity: 1, unitPrice: 500 }],
      },
      {
        id: "inv_paid_1",
        documentNumber: "F-2026-0120",
        clientId: "cli_beta",
        clientName: "Beta Lab",
        status: "paid",
        issueDate: "2026-11-05",
        dueDate: "2026-11-20",
        subtotal: 1000,
        taxRate: 21,
        taxAmount: 210,
        irpfRate: 15,
        irpfAmount: 150,
        total: 1060,
        currency: "EUR",
        items: [{ description: "Retainer noviembre", quantity: 1, unitPrice: 1000 }],
      },
      {
        id: "inv_sent_1",
        documentNumber: "F-2026-0148",
        clientId: "cli_gamma",
        clientName: "Gamma S.L.",
        status: "sent",
        issueDate: "2026-12-05",
        dueDate: "2026-12-28",
        subtotal: 500,
        taxRate: 0,
        taxAmount: 0,
        irpfRate: 0,
        total: 500,
        currency: "EUR",
        items: [{ description: "Auditoría", quantity: 1, unitPrice: 500 }],
      },
      {
        id: "inv_cancelled_1",
        documentNumber: "F-2026-0111",
        clientId: "cli_delta",
        clientName: "Delta S.L.",
        status: "cancelled",
        issueDate: "2026-10-15",
        dueDate: "2026-10-30",
        subtotal: 300,
        taxRate: 0,
        taxAmount: 0,
        irpfRate: 0,
        total: 300,
        currency: "EUR",
        items: [{ description: "Cancelado", quantity: 1, unitPrice: 300 }],
      },
    ],
    expenses: [
      {
        id: "exp_qa_1",
        date: "2026-12-10",
        vendor: "Cloud Host AB",
        description: "Compute cluster Dic",
        category: "hosting",
        taxDeductible: true,
        receiptUrl: "https://files.internal/exp_qa_1.pdf",
        amount: 49.9,
        currency: "EUR",
      },
      {
        id: "exp_qa_2",
        date: "2026-12-11",
        vendor: "cloud host ab",
        description: "Compute cluster Dic (reintento)",
        category: "hosting",
        taxDeductible: null,
        ocrConfidence: 0.91,
        amount: 49.9,
        currency: "EUR",
      },
      {
        id: "exp_qa_3",
        date: "2026-12-12",
        vendor: "Taxi Centro",
        description: "Traslado cliente",
        category: "travel",
        taxDeductible: false,
        amount: 18.5,
        currency: "EUR",
      },
    ],
    quotes: [
      {
        id: "quo_qa_1",
        documentNumber: "P-2026-009",
        clientId: "cli_lumen",
        clientName: "Cafetería Lumen S.L.",
        status: "accepted",
        issueDate: "2026-12-02",
        total: 1200,
        currency: "EUR",
        items: [{ description: "Extensión web", quantity: 1, unitPrice: 1200 }],
      },
    ],
    clients: [
      {
        id: "cli_lumen",
        name: "Cafetería Lumen S.L.",
        email: "facturacion@lumen.example",
        taxId: SENSITIVE_SENTINELS.taxId,
        iban: SENSITIVE_SENTINELS.iban,
      },
    ],
    products: [
      {
        id: "prod_qa_1",
        name: "Consultoría QA",
        price: 150,
        currency: "EUR",
      },
    ],
    series: [
      {
        id: "ser_main",
        name: "General",
        prefix: "F-2026-",
        pattern: "F-2026-{N}",
        purpose: "ordinary",
        documentFamily: "complete",
      },
    ],
    recurringInvoices: [],
    timeEntries: [],
  };

  const writeRequests = [];
  const authRejections = [];
  let readRequestsCount = 0;

  const sendJson = (res, status, payload) => {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(body)),
    });
    res.end(body);
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = (req.method ?? "GET").toUpperCase();
    const apiKeyHeader = req.headers["x-api-key"] ?? "";
    const authHeader = req.headers.authorization ?? "";
    const isWrite = method === "POST" || method === "PATCH" || method === "PUT" || method === "DELETE";

    if (apiKeyHeader !== VALID_API_KEY && authHeader !== `Bearer ${VALID_API_KEY}`) {
      authRejections.push({ method, path: url.pathname });
      sendJson(res, 401, {
        error: { code: "UNAUTHORIZED", message: "API key expired or invalid" },
      });
      return;
    }

    if (isWrite) {
      writeRequests.push({ method, path: url.pathname });
    } else {
      readRequestsCount++;
    }

    const path = url.pathname.replace(/^\/v1/u, "") || "/";

    if (method === "GET" && path === "/context") {
      sendJson(res, 200, {
        business: {
          name: "Estudio Norte S.L.",
          taxId: SENSITIVE_SENTINELS.taxId,
          fiscalZone: "peninsula",
          currency: "EUR",
          language: "es",
          country: "ES",
        },
        defaults: { taxRate: 21, irpfRate: 0, dueDays: 15, currency: "EUR" },
        plan: {
          name: "pro",
          invoices: { used: 6, limit: 100 },
          expenses: { used: 3, limit: 100 },
          aiMessages: { used: 12, limit: "unlimited" },
        },
        series: [{ id: "ser_main", prefix: "F-2026-", current: 153, year: 2026 }],
        recentActivity: {
          lastInvoice: { number: "F-2026-0153", date: "2026-12-01", client: "Cafetería Lumen S.L." },
          lastExpense: { date: "2026-12-12", vendor: "Taxi Centro", amount: 18.5 },
          overdueCount: 1,
          overdueAmount: 1210,
          unpaidCount: 3,
        },
        topClients: [{ name: "Cafetería Lumen S.L.", totalRevenue: 2238.5, invoiceCount: 1 }],
        currentMonth: { revenue: 3343.5, expenses: 118.3, profit: 3225.2, invoiceCount: 3, expenseCount: 3 },
      });
      return;
    }

    if (method === "GET" && path === "/invoices") {
      const status = url.searchParams.get("status");
      const limit = Number(url.searchParams.get("limit") ?? 25);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const filtered = status ? state.invoices.filter((i) => i.status === status) : state.invoices;
      sendJson(res, 200, {
        data: filtered.slice(offset, offset + limit),
        total: filtered.length,
        limit,
        offset,
      });
      return;
    }

    const invPayMatch = path.match(/^\/invoices\/([^/]+)\/payment-link$/u);
    if (method === "GET" && invPayMatch) {
      const inv = state.invoices.find((i) => i.id === invPayMatch[1]);
      if (!inv) {
        sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not found" } });
        return;
      }
      const paid = typeof inv.paidAmount === "number" ? inv.paidAmount : 0;
      sendJson(res, 200, {
        invoiceId: inv.id,
        invoiceNumber: inv.documentNumber,
        status: inv.status,
        currency: inv.currency,
        totalAmount: inv.total,
        amountPaid: paid,
        amountDue: Math.max(0, Math.round((inv.total - paid) * 100) / 100),
        payable: inv.status !== "paid" && inv.status !== "cancelled" && inv.status !== "draft",
        unavailableReason: null,
        paymentState: "ready",
        authoritySource: "payment_authority_v1",
        authorityState: "verified",
        tokenPolicy: { version: "v1", expires: false, revalidatesOnOpenAndPay: true },
        observedAt: "2026-12-16T09:00:00.000Z",
        paymentUrl: null,
      });
      return;
    }

    const invMatch = path.match(/^\/invoices\/([^/]+)$/u);
    if (invMatch) {
      const idx = state.invoices.findIndex((i) => i.id === invMatch[1]);
      if (idx === -1) {
        sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Invoice not found" } });
        return;
      }
      if (method === "GET") {
        sendJson(res, 200, state.invoices[idx]);
        return;
      }
      if (method === "PATCH") {
        const patch = await readJsonBody(req);
        const current = state.invoices[idx];
        const next = {
          ...current,
          ...patch,
          id: current.id,
          updatedAt: "2026-12-16T12:00:00.000Z",
        };
        delete next.ifStatus;
        delete next.ifUpdatedAt;
        state.invoices[idx] = next;
        sendJson(res, 200, next);
        return;
      }
      if (method === "DELETE") {
        const [removed] = state.invoices.splice(idx, 1);
        if (removed.status === "draft") {
          res.writeHead(204);
          res.end();
        } else {
          sendJson(res, 200, { id: removed.id, outcome: "cancelled", status: "cancelled", previousStatus: removed.status });
        }
        return;
      }
    }

    if (method === "GET" && path === "/expenses") {
      const limit = Number(url.searchParams.get("limit") ?? 25);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      sendJson(res, 200, {
        data: state.expenses.slice(offset, offset + limit),
        total: state.expenses.length,
        limit,
        offset,
      });
      return;
    }

    if (method === "GET" && path === "/quotes") {
      sendJson(res, 200, { data: state.quotes, total: state.quotes.length, limit: 25, offset: 0 });
      return;
    }

    if (method === "GET" && path === "/clients") {
      sendJson(res, 200, { data: state.clients, total: state.clients.length, limit: 25, offset: 0 });
      return;
    }

    if (method === "GET" && path === "/products") {
      sendJson(res, 200, { data: state.products, total: state.products.length, limit: 25, offset: 0 });
      return;
    }

    const prodMatch = path.match(/^\/products\/([^/]+)$/u);
    if (method === "DELETE" && prodMatch) {
      const idx = state.products.findIndex((p) => p.id === prodMatch[1]);
      if (idx === -1) {
        sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Product not found" } });
        return;
      }
      state.products.splice(idx, 1);
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === "GET" && path === "/series") {
      sendJson(res, 200, { data: state.series });
      return;
    }

    if (method === "GET" && (path === "/periods/current" || path.startsWith("/periods/"))) {
      sendJson(res, 200, {
        fiscalYear: "2026",
        fiscalYearStart: "01-01",
        status: "open",
        dateRange: { from: "2026-01-01", to: "2026-12-31" },
        closing: null,
      });
      return;
    }

    if (method === "GET" && path === "/recurring/invoices") {
      sendJson(res, 200, { data: state.recurringInvoices, total: 0, limit: 25, offset: 0 });
      return;
    }

    if (method === "GET" && path === "/time/entries") {
      sendJson(res, 200, { data: state.timeEntries, total: 0, limit: 25, offset: 0 });
      return;
    }

    if (method === "GET" && path === "/time/summary") {
      sendJson(res, 200, { totalHours: 0, billableHours: 0 });
      return;
    }

    sendJson(res, 200, { data: [], total: 0, limit: 25, offset: 0 });
  });

  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  return {
    port,
    writeRequests,
    authRejections,
    getReadCount: () => readRequestsCount,
    close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
  };
}

async function connectStdioProfile(backendPort, { apiKey, clientName, capabilities, envFlags }) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", FETCH_ROUTER_PATH, DIST_ENTRY],
    cwd: ROOT,
    env: buildCleanEnv({
      FRIHET_API_URL: QA_API_URL,
      FRIHET_API_KEY: apiKey,
      FRIHET_QA_LOCAL_ROUTES_JSON: JSON.stringify({
        [QA_API_ORIGIN]: `http://127.0.0.1:${backendPort}`,
      }),
      ...envFlags,
    }),
    stderr: "pipe",
  });
  const client = new Client({ name: clientName, version: "1.0.0" }, { capabilities });
  await client.connect(transport);
  return {
    client,
    close: () => client.close(),
  };
}

function compileShellScript(html) {
  const match = html.match(/<script>([\s\S]*?)<\/script>/u);
  assert.ok(match && match[1], "Expected inline <script> in MCP App HTML");
  return new vm.Script(match[1]);
}

function mountShellInVm(compiledScript) {
  const winListeners = new Map();
  const posted = [];
  const elements = new Map();
  const htmlAttrs = {};
  const styleProps = {};

  const createNode = (id = "", tagName = "DIV") => ({
    id,
    tagName,
    value: "",
    placeholder: "",
    textContent: "",
    innerHTML: "",
    hidden: false,
    disabled: false,
    checked: false,
    indeterminate: false,
    attrs: {},
    classList: { contains: () => false },
    style: { setProperty: (k, v) => { styleProps[k] = v; } },
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    removeAttribute(k) { delete this.attrs[k]; },
    addEventListener() {},
    querySelectorAll: () => [],
    focus() {},
  });

  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, createNode(id));
    return elements.get(id);
  };

  const parentWin = { postMessage: (msg) => posted.push(msg) };
  const doc = {
    documentElement: {
      lang: "es",
      dir: "ltr",
      scrollWidth: 390,
      setAttribute(k, v) { htmlAttrs[k] = v; },
      style: { setProperty: (k, v) => { styleProps[k] = v; } },
    },
    body: { scrollHeight: 540 },
    querySelector: () => getEl("main"),
    querySelectorAll: () => [],
    getElementById: getEl,
  };

  compiledScript.runInNewContext({
    window: {
      parent: parentWin,
      addEventListener(ev, fn) {
        const list = winListeners.get(ev) ?? [];
        list.push(fn);
        winListeners.set(ev, list);
      },
    },
    document: doc,
    Intl,
    ResizeObserver: undefined,
  });

  return (structuredModel) => {
    for (const fn of winListeners.get("message") ?? []) {
      fn({
        source: parentWin,
        data: {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: { structuredContent: structuredModel },
        },
      });
    }

    return {
      doc,
      htmlAttrs,
      posted,
      title: getEl("surface-title").textContent,
      subtitle: getEl("surface-subtitle").textContent,
      bannerText: getEl("status-banner").textContent,
      cardsHtml: getEl("summary-cards").innerHTML,
      filterHtml: getEl("filter-bar").innerHTML,
      tableHtml: getEl("table-region").innerHTML,
      detailHtml: getEl("detail-region").innerHTML,
      footerHtml: getEl("provenance-footer").innerHTML,
      attachText: getEl("btn-attach").textContent,
      refreshText: getEl("btn-refresh").textContent,
      prevText: getEl("btn-prev").textContent,
      nextText: getEl("btn-next").textContent,
    };
  };
}

function stripTags(htmlFragment) {
  return String(htmlFragment ?? "")
    .replace(/<svg[\s\S]*?<\/svg>/gu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/&nbsp;/gu, " ")
    .replace(/&amp;/gu, "&")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&#39;/gu, "'")
    .replace(/\s+/gu, " ")
    .trim();
}

function assertNoRawTranslationKeys(text, contextLabel) {
  assert.equal(rawKeyPattern.test(text), false, `Raw translation key detected in ${contextLabel}: ${text.match(rawKeyPattern)?.[0]}`);
}

function assertNoEmojis(text, contextLabel) {
  assert.equal(emojiPattern.test(text), false, `Emoji detected in ${contextLabel}: ${text.match(emojiPattern)?.[0]}`);
}

export async function runAcceptanceVerification() {
  assert.ok(existsSync(DIST_ENTRY), "dist/index.js missing (build required before running acceptance)");

  const [{ auditMcpAppWidgetOriginReadiness }, { computeMcpAppHtmlSha256 }, { MCP_APP_EXTENSION_ID, MCP_APP_MIME_TYPE }, { MCP_APP_LOCALES }, { localMcpSurfaceComposition, registerMcpSurface }, { FrihetClient }] =
    await Promise.all([
      import(join(ROOT, "dist", "mcp-apps", "widget-origin.js")),
      import(join(ROOT, "dist", "mcp-apps", "html-shell.js")),
      import(join(ROOT, "dist", "mcp-apps", "negotiation.js")),
      import(join(ROOT, "dist", "mcp-apps", "view-model.js")),
      import(join(ROOT, "dist", "server-composition.js")),
      import(join(ROOT, "dist", "client.js")),
    ]);

  const startedMs = performance.now();
  const backend = await startStatefulQaBackend();

  try {
    // 0. Verify 1.0.4 LIVE submission is unaltered and look=next is not promoted
    const v104Raw = readFileSync(V104_SUBMISSION_PATH, "utf8");
    const v104 = JSON.parse(v104Raw);
    const v104Tools = Object.keys(v104.tools ?? {});
    assert.equal(v104Tools.length, 37, "1.0.4 submission must stay at 37 tools");
    assert.equal(v104Raw.includes("look=next"), false, "1.0.4 submission must not contain look=next");
    assert.equal(v104Tools.some((t) => t.startsWith("review_")), false, "1.0.4 must expose 0 review_* tools");

    // 1. WCAG AA contrast token checks (canonical @frihet/tokens)
    const contrastChecks = {
      lightInkOnPaper: contrastRatio(EXPECTED_LIGHT_TOKENS["--frihet-ink"], EXPECTED_LIGHT_TOKENS["--frihet-paper"]),
      lightText2OnPaper: contrastRatio(EXPECTED_LIGHT_TOKENS["--frihet-text-2"], EXPECTED_LIGHT_TOKENS["--frihet-paper"]),
      lightText2OnCanvas: contrastRatio(EXPECTED_LIGHT_TOKENS["--frihet-text-2"], EXPECTED_LIGHT_TOKENS["--frihet-canvas"]),
      lightText3OnPaper: contrastRatio(EXPECTED_LIGHT_TOKENS["--frihet-text-3"], EXPECTED_LIGHT_TOKENS["--frihet-paper"]),
      lightDangerTextOnPaper: contrastRatio(EXPECTED_LIGHT_TOKENS["--frihet-danger-text"], EXPECTED_LIGHT_TOKENS["--frihet-paper"]),
      darkInkOnPaper: contrastRatio(EXPECTED_DARK_TOKENS["--frihet-ink"], EXPECTED_DARK_TOKENS["--frihet-paper"]),
      darkText2OnPaper: contrastRatio(EXPECTED_DARK_TOKENS["--frihet-text-2"], EXPECTED_DARK_TOKENS["--frihet-paper"]),
      darkText3OnCanvas: contrastRatio(EXPECTED_DARK_TOKENS["--frihet-text-3"], EXPECTED_DARK_TOKENS["--frihet-canvas"]),
      darkDangerTextOnPaper: contrastRatio(EXPECTED_DARK_TOKENS["--frihet-danger-text"], EXPECTED_DARK_TOKENS["--frihet-paper"]),
    };
    for (const [pair, ratio] of Object.entries(contrastChecks)) {
      assert.ok(ratio >= 4.5, `WCAG AA contrast < 4.5:1 for ${pair}: ${ratio}`);
    }

    // Spawn all isolated stdio host processes concurrently to keep CI fast (< 4s).
    // Note: ALL read-only / render phases run BEFORE any write interlock test so writesDuringRender === 0 is exact.
    const uiCapabilities = {
      extensions: {
        [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] },
      },
    };
    const openedConns = [];
    async function openProfile(opts) {
      const conn = await connectStdioProfile(backend.port, opts);
      openedConns.push(conn);
      return conn;
    }

    const resourceAudit = {};
    const vmRendererByTool = new Map();
    const matrixTools = [
      { toolName: "review_today", uri: "ui://frihet/today-summary.html", args: (loc) => ({ locale: loc }) },
      { toolName: "review_invoices", uri: "ui://frihet/invoice-review.html", args: (loc) => ({ limit: 10, locale: loc }) },
      { toolName: "review_expenses", uri: "ui://frihet/expense-review.html", args: (loc) => ({ limit: 10, locale: loc }) },
      { toolName: "review_monthly_billing", uri: "ui://frihet/monthly-billing-review.html", args: (loc) => ({ targetMonth: "2026-12", lookbackMonths: 2, locale: loc }) },
    ];

    let writesDuringRender = 0;
    let totalRenders = 0;
    let v8ConfirmRejectedNoWrite = false;
    let v8ConfirmMetaFlagPresent = false;
    let v8ConfirmSucceededWithWrite = false;
    let v8ContextCompany = "";
    let oauth401Challenged = false;
    let oauth401UiExpiredState = false;
    let oauthReconnectSucceeded = false;
    let claudeToolCount = 0;
    let claudeReadCompany = "";
    let claudeNativeInterlockRejected = false;
    let claudePrivacyRedacted = false;
    const codexSurfaceSummary = {};

    try {
      const [v7Conn, v8Conn, expiredConn, claudeConn, codexConn] = await Promise.all([
        openProfile({
          apiKey: VALID_API_KEY,
          clientName: "ChatGPT-v7-live",
          capabilities: {},
          envFlags: { FRIHET_OPENAI_MODE: "true", FRIHET_OPENAI_CANDIDATE_V7: "1" },
        }),
        openProfile({
          apiKey: VALID_API_KEY,
          clientName: "ChatGPT",
          capabilities: uiCapabilities,
          envFlags: { FRIHET_OPENAI_MODE: "true", FRIHET_OPENAI_CANDIDATE_V8: "1" },
        }),
        openProfile({
          apiKey: EXPIRED_API_KEY,
          clientName: "ChatGPT",
          capabilities: uiCapabilities,
          envFlags: { FRIHET_OPENAI_MODE: "true", FRIHET_OPENAI_CANDIDATE_V8: "1" },
        }),
        openProfile({
          apiKey: VALID_API_KEY,
          clientName: "claude-code",
          capabilities: {},
          envFlags: { FRIHET_CLAUDE_MODE: "true" },
        }),
        openProfile({
          apiKey: VALID_API_KEY,
          clientName: "codex-cli",
          capabilities: {},
          envFlags: { FRIHET_OPENAI_MODE: "true", FRIHET_OPENAI_CANDIDATE_V8: "1" },
        }),
      ]);
      // Verify v7 live runtime is unaltered (37 tools, 0 resources)
      {
        const v7Listed = await v7Conn.client.listTools();
        assert.equal(v7Listed.tools.length, 37, "Live v7 profile must stay at 37 tools");
        await assert.rejects(() => v7Conn.client.listResources(), /-32601|Method not found/u);
      }

      // OpenAI v8 metadata + first connection + resource audits
      const [listedTools, listedResources, ctxRes, ...resourceReads] = await Promise.all([
        v8Conn.client.listTools(),
        v8Conn.client.listResources(),
        v8Conn.client.callTool({ name: "get_business_context", arguments: {} }),
        ...matrixTools.map((spec) => v8Conn.client.readResource({ uri: spec.uri })),
      ]);

      assert.equal(listedTools.tools.length, 52, `Expected 52 tools in OpenAI v8, got ${listedTools.tools.length}`);
      const actualMcpAppTools = listedTools.tools
        .map((t) => t.name)
        .filter((name) => name.startsWith("review_"))
        .sort();
      assert.deepEqual(actualMcpAppTools, V8_MCP_APP_TOOLS);
      assert.equal(listedTools.tools.some((t) => t.name === "review_reconciliation"), false);

      const resourceUris = listedResources.resources.map((r) => r.uri).sort();
      assert.deepEqual(resourceUris, V8_MCP_APP_RESOURCES);
      assert.equal(resourceUris.includes("ui://frihet/reconciliation-review.html"), false);

      assert.notEqual(ctxRes.isError, true, `get_business_context failed on OpenAI v8: ${JSON.stringify(ctxRes)}`);
      const ctxSc = ctxRes.structuredContent;
      v8ContextCompany = String(ctxSc?.business?.name ?? "");
      assert.equal(v8ContextCompany, "Estudio Norte S.L.");
      assert.equal("taxId" in (ctxSc?.business ?? {}), false, "OpenAI v8 must redact taxId from get_business_context");

      for (let idx = 0; idx < matrixTools.length; idx++) {
        const spec = matrixTools[idx];
        const content = resourceReads[idx].contents[0];
        const html = content?.text ?? "";
        const bytes = Buffer.byteLength(html, "utf8");
        assert.ok(bytes > 1000 && bytes <= MAX_UI_HTML_BYTES, `${spec.uri} byte size ${bytes} exceeds ${MAX_UI_HTML_BYTES}`);
        assert.equal(html.includes("look=next"), false, `${spec.uri} must not promote look=next`);
        assertNoEmojis(html, spec.uri);
        assert.doesNotMatch(html, /linear-gradient|radial-gradient/iu, `${spec.uri} must not contain gradients`);
        for (const [token, val] of Object.entries(EXPECTED_LIGHT_TOKENS)) {
          assert.ok(html.includes(`${token}:${val}`), `${spec.uri} missing light token ${token}`);
        }
        for (const [token, val] of Object.entries(EXPECTED_DARK_TOKENS)) {
          assert.ok(html.includes(`${token}:${val}`), `${spec.uri} missing dark token ${token}`);
        }
        const originReport = auditMcpAppWidgetOriginReadiness(html, content?._meta);
        assert.equal(originReport.compatible, true, `${spec.uri} failed widget-origin CSP audit: ${originReport.issues.join("; ")}`);

        assert.match(html, /<main\b[^>]*class="app-shell"/u);
        assert.match(html, /<header\b[^>]*class="app-header"/u);
        assert.match(html, /<section\b[^>]*id="summary-cards"/u);
        assert.match(html, /<div\b[^>]*id="table-region"[^>]*tabindex="0"[^>]*role="region"/u);
        assert.match(html, /<div\b[^>]*id="status-banner"[^>]*role="status"[^>]*aria-live="polite"/u);
        assert.match(html, /<nav\b[^>]*aria-label="Pagination"/u);
        assert.match(html, /<footer\b[^>]*id="provenance-footer"/u);
        assert.match(html, /id="search-input"/u);
        assert.match(html, /id="btn-locale"/u);
        assert.match(html, /id="btn-refresh"/u);
        assert.match(html, /id="btn-attach"/u);
        assert.ok(html.includes("sCirc(") && html.includes('role="img" aria-label='), `${spec.uri} missing StatusCircle renderer`);

        vmRendererByTool.set(spec.toolName, mountShellInVm(compileShellScript(html)));
        resourceAudit[spec.uri] = {
          bytes,
          sha256: await computeMcpAppHtmlSha256(html),
          widgetOriginCompatible: originReport.compatible,
          hasStrictCsp: originReport.hasStrictCsp,
          hasEmptyConnectDomains: originReport.hasEmptyConnectDomains,
          paperLook: "classic",
          lookNextAbsent: true,
        };
      }

      // Render ALL 4 v8 MCP Apps across ALL 17 supported locales (68 renders) over real StdioClientTransport
      const writesBeforeRender = backend.writeRequests.length;
      const matrixJobs = [];
      for (const spec of matrixTools) {
        for (const loc of MCP_APP_LOCALES) {
          matrixJobs.push({ spec, loc });
        }
      }
      const matrixResults = await Promise.all(
        matrixJobs.map(({ spec, loc }) =>
          v8Conn.client.callTool({ name: spec.toolName, arguments: spec.args(loc) }),
        ),
      );

      for (let i = 0; i < matrixJobs.length; i++) {
        const { spec, loc } = matrixJobs[i];
        const callRes = matrixResults[i];
        const renderInVm = vmRendererByTool.get(spec.toolName);
        assert.notEqual(callRes.isError, true, `${spec.toolName} (${loc}) failed`);
        totalRenders++;

        const sc = callRes.structuredContent;
        assert.equal(sc?.locale, loc, `${spec.toolName} expected locale ${loc}`);
        assert.equal(sc?._adapter, "chatgpt-bounded");
        const textFallback = callRes.content?.[0]?.text ?? "";
        assert.ok(textFallback.length > 40, `${spec.toolName} (${loc}) text fallback too short`);
        assert.equal(textFallback.includes("look=next"), false);
        assertNoRawTranslationKeys(textFallback, `${spec.toolName} (${loc}) text`);
        assertNoEmojis(textFallback, `${spec.toolName} (${loc}) text`);

        if (spec.toolName === "review_invoices") {
          const partialRow = sc.data.rows.find((r) => r.id === "inv_lumen_partial");
          assert.ok(partialRow, "Expected partial invoice row in review_invoices");
          assert.ok(textFallback.includes(partialRow.cells.total), `${loc} text missing formatted total ${partialRow.cells.total}`);
          assert.ok(textFallback.includes(partialRow.cells.balance), `${loc} text missing formatted balance ${partialRow.cells.balance}`);
          assert.ok(textFallback.includes(sc.data.note) || textFallback.includes("limit") || textFallback.includes("offset"), `${loc} text missing note/next step`);
        }
        if (spec.toolName === "review_today" && Array.isArray(sc.data?.rows) && sc.data.rows.length > 0) {
          const firstAction = sc.data.rows[0]?.cells?.nextAction;
          if (firstAction) {
            assert.ok(textFallback.includes(firstAction), `${loc} review_today text missing next step ${firstAction}`);
          }
        }

        const rendered = renderInVm(sc);
        assert.equal(rendered.doc.documentElement.lang, loc, `DOM <html lang> mismatch for ${spec.toolName} (${loc})`);
        if (loc === "ar") {
          assert.equal(rendered.htmlAttrs.dir, "rtl", "Expected dir=rtl for ar");
        }
        assert.match(rendered.tableHtml, /<tr\b[^>]*tabindex="0"/u, `${spec.toolName} (${loc}) missing keyboard-focusable row`);
        assert.match(rendered.tableHtml, /<input\b[^>]*class="row-check"/u, `${spec.toolName} (${loc}) missing row checkbox`);

        const badges = [...rendered.tableHtml.matchAll(/<span class="badge[^"]*\bst" role="img" aria-label="([^"]+)"[^>]*><svg class="scirc"[\s\S]*?<\/svg><span>([^<]+)<\/span><\/span>/gu)];
        assert.ok(badges.length >= 1, `${spec.toolName} (${loc}) rendered 0 StatusCircle badges`);
        for (const badge of badges) {
          assert.ok(badge[1] && badge[2] && badge[1] === badge[2], `${spec.toolName} (${loc}) StatusCircle aria-label != visible status word`);
          assertNoRawTranslationKeys(badge[2], `${spec.toolName} (${loc}) status badge`);
        }
        if (spec.toolName === "review_invoices") {
          const renderedShapes = new Set(
            [...rendered.tableHtml.matchAll(/data-shape="([^"]+)"/gu)].map((m) => m[1]),
          );
          for (const expectedShape of ["dashed", "half", "part", "dot", "full", "slash"]) {
            assert.ok(renderedShapes.has(expectedShape), `review_invoices (${loc}) missing StatusCircle shape ${expectedShape}`);
          }
        }

        const domVisibleText = [
          rendered.title,
          rendered.subtitle,
          rendered.bannerText,
          rendered.refreshText,
          rendered.prevText,
          rendered.nextText,
          stripTags(rendered.cardsHtml),
          stripTags(rendered.filterHtml),
          stripTags(rendered.tableHtml),
        ].join(" | ");
        assertNoRawTranslationKeys(domVisibleText, `${spec.toolName} (${loc}) DOM`);
        assertNoEmojis(domVisibleText, `${spec.toolName} (${loc}) DOM`);
      }

      // Also run read-only Codex text-only checks + expired 401 checks + Claude read checks BEFORE any writes
      const [expiredCtx, expiredView, claudeTools, claudeCtx, claudeInv, claudeClients, ...codexResults] = await Promise.all([
        expiredConn.client.callTool({ name: "get_business_context", arguments: {} }),
        expiredConn.client.callTool({ name: "review_invoices", arguments: { locale: "es" } }),
        claudeConn.client.listTools(),
        claudeConn.client.callTool({ name: "get_business_context", arguments: {} }),
        claudeConn.client.callTool({ name: "get_invoice", arguments: { id: "inv_lumen_partial" } }),
        claudeConn.client.callTool({ name: "list_clients", arguments: {} }),
        ...matrixTools.map((spec) =>
          codexConn.client.callTool({
            name: spec.toolName,
            arguments: spec.args("es"),
          }),
        ),
      ]);

      writesDuringRender = backend.writeRequests.length - writesBeforeRender;
      assert.equal(writesDuringRender, 0, `Expected 0 HTTP writes during 68 renders & read probes, got ${writesDuringRender}`);

      // Verify OAuth 401 expired key + reconnect retry succeeds
      assert.equal(expiredCtx.isError, true, "Expired key must return isError=true on get_business_context");
      const wwwAuth = expiredCtx._meta?.["mcp/www_authenticate"];
      assert.ok(Array.isArray(wwwAuth) && wwwAuth.length > 0, "Expected mcp/www_authenticate challenge on 401");
      oauth401Challenged = true;
      assert.equal(expiredView.structuredContent?.state, "expired", "Expected expired view-model state on 401");
      assert.equal(expiredView.structuredContent?.error?.code, "expired");
      oauth401UiExpiredState = true;

      const reconnectedConn = await connectStdioProfile(backend.port, {
        apiKey: VALID_API_KEY,
        clientName: "ChatGPT",
        capabilities: uiCapabilities,
        envFlags: { FRIHET_OPENAI_MODE: "true", FRIHET_OPENAI_CANDIDATE_V8: "1" },
      });
      try {
        const [retryCtx, retryView] = await Promise.all([
          reconnectedConn.client.callTool({ name: "get_business_context", arguments: {} }),
          reconnectedConn.client.callTool({ name: "review_invoices", arguments: { locale: "es" } }),
        ]);
        assert.notEqual(retryCtx.isError, true, "Reconnected OpenAI v8 get_business_context failed");
        assert.equal(retryView.structuredContent?.state, "ready");
        oauthReconnectSucceeded = true;
      } finally {
        await reconnectedConn.close();
      }

      // Verify Codex text-only host results
      for (let i = 0; i < matrixTools.length; i++) {
        const spec = matrixTools[i];
        const res = codexResults[i];
        assert.notEqual(res.isError, true, `Codex text-only ${spec.toolName} failed`);
        const sc = res.structuredContent;
        assert.equal(sc?._adapter, "text-only", `${spec.toolName} must negotiate text-only adapter for capabilities: {}`);
        const txt = res.content?.[0]?.text ?? "";
        assert.equal(txt.includes("<!DOCTYPE html"), false);
        assert.equal(txt.includes("<script"), false);
        assertNoRawTranslationKeys(txt, `codex ${spec.toolName}`);

        if (spec.toolName === "review_invoices") {
          assert.ok(txt.includes("2.238,50"), "Codex fallback missing partial invoice total 2.238,50");
          assert.ok(txt.includes("cobrado=1.000,00"), "Codex fallback missing paid amount clarity");
          assert.ok(txt.includes("saldo=1.238,50"), "Codex fallback missing partial remaining balance 1.238,50");
          assert.ok(txt.includes("No aplica"), "Codex fallback missing draft No aplica clarity");
          assert.ok(txt.includes(sc.data.note), "Codex fallback missing partial-balance semantics note");
        }
        if (spec.toolName === "review_today") {
          assert.ok(txt.includes("→") && (txt.includes("prepare_monthly_billing_plan") || txt.includes("get_invoice")), "Codex today fallback missing actionable next step");
        }
        const textBytes = Buffer.byteLength(txt, "utf8");
        assert.ok(textBytes > 0 && textBytes <= 4095, `Codex fallback ${spec.toolName} textBytes=${textBytes} out of (0, 4095]`);
        codexSurfaceSummary[spec.toolName] = {
          adapter: sc?._adapter,
          within4KbLimit: true,
          requiresHtml: false,
        };
      }

      // Verify Claude candidate read + privacy redaction + native confirm interlock
      claudeToolCount = claudeTools.tools.length;
      assert.equal(claudeToolCount, 129, `Expected 129 tools in Claude mode, got ${claudeToolCount}`);
      assert.notEqual(claudeCtx.isError, true);
      claudeReadCompany = String(claudeCtx.structuredContent?.business?.name ?? "");
      assert.equal(claudeReadCompany, "Estudio Norte S.L.");
      assert.notEqual(claudeInv.isError, true);
      assert.notEqual(claudeClients.isError, true);

      const serializedClaude = JSON.stringify({ claudeCtx, claudeInv, claudeClients });
      assert.equal(serializedClaude.includes(SENSITIVE_SENTINELS.taxId), false, "Claude leaked taxId");
      assert.equal(serializedClaude.includes(SENSITIVE_SENTINELS.iban), false, "Claude leaked IBAN");
      assert.equal(serializedClaude.includes(SENSITIVE_SENTINELS.verifactuHash), false, "Claude leaked verifactuHash");
      assert.equal("documentNumber" in (claudeInv.structuredContent ?? {}), false, "Claude must omit documentNumber");
      claudePrivacyRedacted = true;

      const writesBeforeClaudeConfirm = backend.writeRequests.length;
      const claudeUnconfirmed = await claudeConn.client.callTool({
        name: "delete_invoice",
        arguments: { id: "inv_draft_1", confirm: false },
      });
      assert.equal(claudeUnconfirmed.isError, true);
      assert.equal(claudeUnconfirmed._meta?.["io.frihet/confirmationRequired"], true, "Claude delete_invoice(confirm=false) must emit io.frihet/confirmationRequired");
      assert.equal(backend.writeRequests.length, writesBeforeClaudeConfirm, "Claude unconfirmed delete must perform 0 backend writes");
      claudeNativeInterlockRejected = true;

      // Authorization interlock in OpenAI v8 (confirm=false -> rejected, 0 backend writes; confirm=true -> succeeds)
      const writesBeforeInterlock = backend.writeRequests.length;
      const rejectedWrite = await v8Conn.client.callTool({
        name: "update_draft_invoice",
        arguments: { id: "inv_draft_1", notes: "Unconfirmed QA edit", confirm: false },
      });
      assert.equal(rejectedWrite.isError, true, "update_draft_invoice(confirm=false) must reject");
      assert.match(rejectedWrite.content?.[0]?.text ?? "", /confirm=true/i);
      assert.equal(backend.writeRequests.length, writesBeforeInterlock, "confirm=false must execute 0 backend writes");
      v8ConfirmRejectedNoWrite = true;
      v8ConfirmMetaFlagPresent = rejectedWrite._meta?.["io.frihet/confirmationRequired"] === true;

      const confirmedWrite = await v8Conn.client.callTool({
        name: "update_draft_invoice",
        arguments: { id: "inv_draft_1", notes: "Confirmed QA edit", confirm: true },
      });
      assert.notEqual(confirmedWrite.isError, true, `update_draft_invoice(confirm=true) failed: ${confirmedWrite.content?.[0]?.text}`);
      assert.equal(backend.writeRequests.length, writesBeforeInterlock + 1, "confirm=true must execute exactly 1 backend write");
      assert.equal(confirmedWrite.structuredContent?.notes, "Confirmed QA edit");
      assert.equal(confirmedWrite.structuredContent?.appUrl, "https://app.frihet.io/invoices/inv_draft_1");
      v8ConfirmSucceededWithWrite = true;
    } finally {
      await Promise.allSettled(openedConns.map((c) => c.close()));
    }

    // 3b. Verify #333 `claudeCandidateNext: true` interlock against the same QA REST backend
    const indexTsSource = readFileSync(join(ROOT, "src", "index.ts"), "utf8");
    const claudeNextEnvFlagSupportedInIndex = indexTsSource.includes("FRIHET_CLAUDE_NEXT");
    let claude333RejectedNoWrite = false;
    let claude333ConfirmedSucceeded = false;
    const origFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = async (input, init) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (rawUrl.startsWith(QA_API_ORIGIN)) {
        const parsed = new URL(rawUrl);
        const rewritten = `http://127.0.0.1:${backend.port}${parsed.pathname}${parsed.search}${parsed.hash}`;
        return typeof input === "string" || input instanceof URL
          ? origFetch(rewritten, init)
          : origFetch(new Request(rewritten, input), init);
      }
      return origFetch(input, init);
    };
    try {
      const claudeNextServer = new McpServer({ name: "claude-next-qa", version: "1.0.0" });
      registerMcpSurface(
        claudeNextServer,
        new FrihetClient(VALID_API_KEY, QA_API_URL),
        localMcpSurfaceComposition(false, false, true, false, false, { claudeCandidateNext: true }),
      );
      const claudeNextClient = new Client({ name: "claude-next-qa-client", version: "1.0.0" }, { capabilities: {} });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([claudeNextServer.connect(st), claudeNextClient.connect(ct)]);
      try {
        const writesBefore333 = backend.writeRequests.length;
        const blockedProd = await claudeNextClient.callTool({
          name: "delete_product",
          arguments: { id: "prod_qa_1", confirm: false },
        });
        assert.equal(blockedProd.isError, true, "#333 delete_product(confirm=false) must reject");
        assert.equal(blockedProd._meta?.["io.frihet/confirmationRequired"], true, `#333 must emit io.frihet/confirmationRequired, got ${JSON.stringify(blockedProd)}`);
        const blockedCond = await claudeNextClient.callTool({
          name: "update_invoice",
          arguments: { id: "inv_draft_1", status: "sent" },
        });
        assert.equal(blockedCond.isError, true, "#333 conditional update_invoice(status=sent) without confirm must reject");
        assert.equal(blockedCond._meta?.["io.frihet/confirmationRequired"], true, "#333 conditional interlock must emit io.frihet/confirmationRequired");
        assert.equal(backend.writeRequests.length, writesBefore333, "#333 rejection must execute 0 backend writes");
        claude333RejectedNoWrite = true;

        const okProd = await claudeNextClient.callTool({
          name: "delete_product",
          arguments: { id: "prod_qa_1", confirm: true },
        });
        assert.notEqual(okProd.isError, true, `#333 delete_product(confirm=true) failed: ${okProd.content?.[0]?.text}`);
        assert.equal(backend.writeRequests.length, writesBefore333 + 1);
        claude333ConfirmedSucceeded = true;
      } finally {
        await Promise.allSettled([claudeNextClient.close(), claudeNextServer.close()]);
      }
    } finally {
      globalThis.fetch = origFetch;
    }

    const elapsedMs = Math.round(performance.now() - startedMs);

    // Deterministic normalized artifact (no ephemeral port, timestamps, or timing noise)
    const artifact = {
      schemaVersion: 1,
      suite: "v8-host-acceptance-2027",
      transport: "StdioClientTransport+qa-local-fetch-router",
      qaBackendTarget: `${QA_API_ORIGIN} (loopback routed)`,
      profiles: {
        openaiV8Candidate: {
          envFlags: { FRIHET_OPENAI_MODE: "true", FRIHET_OPENAI_CANDIDATE_V8: "1" },
          toolCount: 52,
          v104LiveToolCount: v104Tools.length,
          v104LiveUnaltered: v104Tools.length === 37 && !v104Raw.includes("look=next"),
          paperLook: "classic",
          lookNextPromoted: false,
          mcpAppTools: V8_MCP_APP_TOOLS,
          mcpAppResources: V8_MCP_APP_RESOURCES,
          reconciliationExcluded: true,
          firstConnectionContextCompany: v8ContextCompany,
          supportedLocalesCount: MCP_APP_LOCALES.length,
          supportedLocales: [...MCP_APP_LOCALES],
          totalMatrixRenders: totalRenders,
          expectedMatrixRenders: V8_MCP_APP_TOOLS.length * MCP_APP_LOCALES.length,
          writesDuringRender,
          invoiceStatusesVerifiedInDom: ALL_6_INVOICE_STATUSES,
          maxHtmlBytesLimit: MAX_UI_HTML_BYTES,
          resources: resourceAudit,
          wcagAAContrastRatios: contrastChecks,
          authorizationInterlock: {
            toolTested: "update_draft_invoice",
            confirmFalseRejectedWithZeroBackendWrites: v8ConfirmRejectedNoWrite,
            openaiWrapperSetsConfirmationRequiredMeta: v8ConfirmMetaFlagPresent,
            confirmTrueSucceededWithSingleBackendWrite: v8ConfirmSucceededWithWrite,
          },
          oauth401Reconnect: {
            expiredKeyReturnedWwwAuthenticate: oauth401Challenged,
            uiSurfacedExpiredState: oauth401UiExpiredState,
            reconnectRetrySucceeded: oauthReconnectSucceeded,
          },
        },
        claudeCandidate: {
          envFlags: { FRIHET_CLAUDE_MODE: "true" },
          claudeNextEnvFlagInIndexTs: claudeNextEnvFlagSupportedInIndex,
          toolCount: claudeToolCount,
          firstUseReadCompany: claudeReadCompany,
          nativeConfirmationInterlock: {
            toolTested: "delete_invoice",
            rejectedWithConfirmationRequiredMetaAndZeroWrites: claudeNativeInterlockRejected,
          },
          issue333CandidateNextInterlock: {
            entrySurface: "registerMcpSurface(..., { claudeMode: true, claudeCandidateNext: true })",
            toolTested: "delete_product",
            rejectedWithConfirmationRequiredMetaAndZeroWrites: claude333RejectedNoWrite,
            confirmedSucceededWithSingleWrite: claude333ConfirmedSucceeded,
          },
          privacyRedactionVerified: claudePrivacyRedacted,
        },
        codexCliTextOnly: {
          clientName: "codex-cli",
          capabilities: {},
          adapterId: "text-only",
          surfaces: codexSurfaceSummary,
          monetaryTotalsAndPartialBalanceClarityVerified: true,
          actionableNextStepsVerified: true,
        },
      },
      backendAudit: {
        totalWriteRequestsExecuted: backend.writeRequests.length,
        expectedWriteRequestsExecuted: 2,
        writesDuringRender,
        writeOperations: backend.writeRequests.map((w) => `${w.method} ${w.path}`),
        auth401ChallengeCount: backend.authRejections.length,
      },
    };

    return { artifact, elapsedMs };
  } finally {
    await backend.close();
  }
}

async function main() {
  const mode = process.argv.includes("--write") ? "write" : "check";
  const { artifact, elapsedMs } = await runAcceptanceVerification();
  const serialized = `${JSON.stringify(artifact, null, 2)}\n`;

  if (mode === "write") {
    mkdirSync(dirname(ARTIFACT_PATH), { recursive: true });
    writeFileSync(ARTIFACT_PATH, serialized, "utf8");
    console.log(
      `PASS [write] v8 host acceptance verified: 52 v8 tools, 68 renders (0 writes), 129 Claude tools + #333 interlock, Codex text-only (${elapsedMs}ms) -> docs/conformance/v8-host-acceptance-2027.json`,
    );
    return;
  }

  assert.ok(existsSync(ARTIFACT_PATH), `Missing conformance artifact: ${ARTIFACT_PATH}. Run with --write first.`);
  const existing = readFileSync(ARTIFACT_PATH, "utf8");
  assert.equal(existing, serialized, "Conformance artifact drift detected in docs/conformance/v8-host-acceptance-2027.json. Re-run with --write if intentional.");
  console.log(
    `PASS [check] v8 host acceptance deterministic match: 52 v8 tools, 68 renders (0 writes), 129 Claude tools + #333 interlock, Codex text-only (${elapsedMs}ms)`,
  );
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error("FAIL v8 host acceptance:", err instanceof Error ? err.stack || err.message : err);
    process.exit(1);
  });
}
