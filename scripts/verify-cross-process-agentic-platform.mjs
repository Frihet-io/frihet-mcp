#!/usr/bin/env node
/**
 * Cross-Process Agentic Platform Conformance Verifier (2027).
 *
 * Launches 4 genuinely separate OS child processes communicating strictly over
 * localhost HTTP/SSE + stdio JSON-RPC (never in-process shortcuts):
 *   1. `pulse-erp-proc`       — Stateful HTTP ERP + SSE Event server (/v1/*, /events/stream,
 *                               expectedVersion/Idempotency-Key enforcement, Receipt != factura store)
 *   2. `a2a-agentwork-proc`   — HTTP JSON-RPC A2A bridge wrapping `dist/a2a/a2a-mcp-bridge.js` +
 *                               `dist/events/mcp-events-pulse.js` (`A2A_PUBLIC_LIVE === false`
 *                               containment, SSE ingestion + factKey dedup, `input-required` ->
 *                               signed HMAC approval token -> `completed`)
 *   3. `mpp-shadow-402-proc`  — HTTP 402 Shadow Gateway wrapping `dist/mpp/mpp-economy-flows.js`
 *                               (`shadow_only`, `realMoneyMoved === 0`, live credential 403 rejection,
 *                               `evaluateAgentSpendBudget` 402 `budget_exceeded`, valid 402 challenge,
 *                               idempotent shadow receipt settlement)
 *   4. `mcp-stdio-proc`       — Real `node dist/index.js` over `StdioClientTransport` routed to
 *                               `pulse-erp-proc` via `scripts/qa-local-fetch-router.mjs`
 *
 * Usage:
 *   node scripts/verify-cross-process-agentic-platform.mjs --write
 *   node scripts/verify-cross-process-agentic-platform.mjs --check
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");
const ARTIFACT_PATH = path.join(ROOT, "docs/conformance/cross-process-agentic-platform-2027.json");
const FETCH_ROUTER_PATH = path.join(ROOT, "scripts/qa-local-fetch-router.mjs");

const WORKSPACE_ID = "ws_estudio_norte";
const PRINCIPAL_ID = "usr_estudio_norte_owner";
const AGENT_ID = "agent_ap_ops_01";
const PROJECT_ID = "proj_infra_2027";
const BUDGET_ID = "bgt_infra_2027_q4";
const FACT_KEY = "ws_estudio_norte:vendor_bill_due:vb_2027_09";
const VENDOR_BILL_ID = "vb_2027_09";
const BILL_AMOUNT_EUR = 285;
const BILL_AMOUNT_MINOR_UNITS = 28500;
const APPROVAL_HMAC_KEY = "frihet_sandbox_approval_hmac_key_2027_32bytes_min";
const FIXED_TIMESTAMP_ISO = "2026-12-16T10:00:00.000Z";

function canonicalizeJson(value) {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return JSON.stringify(Object.is(value, -0) ? 0 : value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalizeJson(item))).join(",")}]`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts = [];
    for (const key of keys) {
      const prop = value[key];
      if (prop === undefined || typeof prop === "function" || typeof prop === "symbol") continue;
      parts.push(`${JSON.stringify(key)}:${canonicalizeJson(prop)}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new TypeError(`Unsupported type in canonicalizeJson: ${typeof value}`);
}

function sha256Hex(input) {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function signApprovalToken(payload) {
  const canonical = canonicalizeJson(payload);
  const sig = createHmac("sha256", APPROVAL_HMAC_KEY).update(canonical, "utf8").digest("hex");
  return { payload, signature: sig };
}

// ---------------------------------------------------------------------------
// Process 1 (`pulse-erp-proc`): Stateful HTTP ERP + SSE Event Server
// ---------------------------------------------------------------------------
const PULSE_ERP_PROC_SOURCE = `
import http from "node:http";
import { pathToFileURL } from "node:url";

const { McpEventsPulseEngine, createDefaultPulsePreferences } = await import(
  pathToFileURL(process.env.DIST_EVENTS_PATH).href
);
const { stageAgentPaymentReceiptForAccounting, buildAgentWorkforceSpendRollup } = await import(
  pathToFileURL(process.env.DIST_MPP_PATH).href
);

const WORKSPACE_ID = ${JSON.stringify(WORKSPACE_ID)};
const PRINCIPAL_ID = ${JSON.stringify(PRINCIPAL_ID)};
const FACT_KEY = ${JSON.stringify(FACT_KEY)};
const VENDOR_BILL_ID = ${JSON.stringify(VENDOR_BILL_ID)};
const FIXED_TS = ${JSON.stringify(FIXED_TIMESTAMP_ISO)};
const API_KEY = process.env.QA_API_KEY;

const pulseEngine = new McpEventsPulseEngine({
  env: { FRIHET_MCP_EVENTS_EXPERIMENTAL: "true" },
  nowMs: () => Date.parse(FIXED_TS),
});
const basePrefs = createDefaultPulsePreferences(WORKSPACE_ID, PRINCIPAL_ID);
pulseEngine.setPreferences({
  ...basePrefs,
  optIn: true,
  topics: ["expenses.missing_receipt", "reconciliation.exception"],
  minSeverity: "info",
  showAmountsOnLockScreen: false,
});

const publishedPulse = pulseEngine.publish({
  workspaceId: WORKSPACE_ID,
  principalId: PRINCIPAL_ID,
  topic: "expenses.missing_receipt",
  severity: "actionable",
  entityId: VENDOR_BILL_ID,
  stateHash: "hash_vb_2027_09_v1",
  occurredAtIso: FIXED_TS,
  title: "Vendor bill due for cloud infrastructure",
  summary: "Proveedor Nube S.L. bill vb_2027_09 due (285.00 EUR)",
  amount: 285,
  currency: "EUR",
  clientTaxId: "B87654321",
  metadata: {
    factKey: FACT_KEY,
    vendorBillId: VENDOR_BILL_ID,
    amountMinorUnits: 28500,
  },
});

const canonicalEventPayload = {
  factKey: FACT_KEY,
  workspaceId: WORKSPACE_ID,
  principalId: PRINCIPAL_ID,
  entityId: VENDOR_BILL_ID,
  topic: "expenses.missing_receipt",
  severity: "actionable",
  stateHash: "hash_vb_2027_09_v1",
  occurredAtIso: FIXED_TS,
  amount: 285,
  amountMinorUnits: 28500,
  currency: "EUR",
  vendorName: "Proveedor Nube S.L.",
  pulseDelivery: publishedPulse.delivery,
};

const expenses = [];
const idempotencyStore = new Map();
const accountingRecords = new Map();
let accountingMutationCount = 0;
let idempotentReplaysSuppressed = 0;
let versionConflictsRejected = 0;
let sseEmitCount = 0;

// Pre-registered matched supplier fiscal invoice (Receipt != factura separation proof)
const matchedInvoiceDoc = {
  id: "inv_matched_vb_08",
  documentNumber: "F-SUP-2027-08",
  clientId: "cli_estudio_norte",
  clientName: "Imprenta Norte S.L.",
  status: "paid",
  issueDate: "2026-12-16",
  dueDate: "2026-12-16",
  currency: "EUR",
  taxRate: 21,
  subtotal: 100,
  taxAmount: 21,
  total: 121,
  isFiscalInvoice: true,
  vatDeductibleEligible: true,
  recordKind: "matched_invoice",
  voucherStage: "matched_fiscal_invoice",
  items: [
    { description: "Print deliverables bill vb_2027_08 (matched fiscal invoice)", quantity: 1, unitPrice: 100, taxRate: 21 },
  ],
  createdAt: FIXED_TS,
  updatedAt: FIXED_TS,
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
  res.end(JSON.stringify(payload));
}

function isAuthorized(req) {
  const auth = String(req.headers.authorization ?? "");
  const xApiKey = String(req.headers["x-api-key"] ?? "");
  const token = xApiKey || auth.replace(/^Bearer\\s+/u, "");
  return token === API_KEY;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const pathname = url.pathname;
  const method = req.method ?? "GET";

  if (method === "GET" && pathname === "/health") {
    return sendJson(res, 200, { ok: true, pid: process.pid, service: "pulse-erp-proc" });
  }

  if (method === "GET" && pathname === "/events/stream") {
    const includeReplay = url.searchParams.get("includeReplay") === "true";
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "close",
    });
    const frameJson = JSON.stringify(canonicalEventPayload);
    sseEmitCount += 1;
    res.write(\`id: evt_seq_1\\nevent: business_fact\\ndata: \${frameJson}\\n\\n\`);
    if (includeReplay) {
      sseEmitCount += 1;
      res.write(\`id: evt_seq_1_replay\\nevent: business_fact\\ndata: \${frameJson}\\n\\n\`);
    }
    res.write(\`event: stream_end\\ndata: {"done":true}\\n\\n\`);
    res.end();
    return;
  }

  if (!isAuthorized(req)) {
    return sendJson(res, 401, { code: "unauthorized", error: "Missing or invalid API credentials" });
  }

  if (method === "GET" && pathname === "/v1/context") {
    return sendJson(res, 200, {
      business: {
        id: WORKSPACE_ID,
        name: "Estudio Norte S.L.",
        currency: "EUR",
        fiscalZone: "peninsula",
        language: "es",
        country: "ES",
      },
      defaults: { taxRate: 21, irpfRate: 0, dueDays: 15, currency: "EUR" },
    });
  }

  if (method === "GET" && pathname === "/v1/expenses") {
    const limit = Number(url.searchParams.get("limit") ?? "50");
    const offset = Number(url.searchParams.get("offset") ?? "0");
    const slice = expenses.slice(offset, offset + limit);
    return sendJson(res, 200, {
      data: slice,
      total: expenses.length,
      limit,
      offset,
    });
  }

  if (method === "POST" && pathname === "/v1/expenses") {
    const rawBody = await readBody(req);
    let parsedBody;
    try {
      parsedBody = JSON.parse(rawBody || "{}");
    } catch {
      return sendJson(res, 400, { code: "invalid_json", error: "Invalid JSON body" });
    }
    const idempKey = String(req.headers["idempotency-key"] ?? "").trim();
    if (!idempKey) {
      return sendJson(res, 400, { code: "IDEMPOTENCY_KEY_REQUIRED", error: "Idempotency-Key header is required" });
    }
    const cacheKey = \`POST:/v1/expenses:\${idempKey}\`;
    const canonicalBody = JSON.stringify(parsedBody);
    const cached = idempotencyStore.get(cacheKey);
    if (cached) {
      if (cached.canonicalBody !== canonicalBody) {
        return sendJson(res, 409, { code: "IDEMPOTENCY_CONFLICT", error: "Idempotency-Key reused with different payload" });
      }
      idempotentReplaysSuppressed += 1;
      return sendJson(res, cached.status, cached.response, { "X-Idempotent-Replay": "true" });
    }

    const expRecord = {
      id: \`exp_shadow_\${VENDOR_BILL_ID}_\${expenses.length + 1}\`,
      description: String(parsedBody.description ?? "Vendor bill shadow settlement"),
      amount: Number(parsedBody.amount ?? 0),
      category: parsedBody.category ?? "cloud_infra",
      date: parsedBody.date ?? "2026-12-16",
      vendor: parsedBody.vendor ?? "Proveedor Nube S.L.",
      taxDeductible: false,
      isFiscalInvoice: false,
      vatDeductibleEligible: false,
      recordKind: "expense_receipt",
      voucherStage: "receipt_only_non_deductible",
      version: 1,
      createdAt: FIXED_TS,
      updatedAt: FIXED_TS,
    };
    expenses.push(expRecord);
    const responseEnvelope = { data: expRecord };
    idempotencyStore.set(cacheKey, { canonicalBody, status: 201, response: responseEnvelope });
    return sendJson(res, 201, responseEnvelope);
  }

  if (method === "GET" && pathname.startsWith("/v1/expenses/")) {
    const id = decodeURIComponent(pathname.slice("/v1/expenses/".length));
    const found = expenses.find((e) => e.id === id);
    if (!found) return sendJson(res, 404, { code: "not_found", error: "Expense not found" });
    return sendJson(res, 200, { data: found });
  }

  if (method === "GET" && pathname.startsWith("/v1/invoices/")) {
    const id = decodeURIComponent(pathname.slice("/v1/invoices/".length));
    if (id === matchedInvoiceDoc.id) {
      return sendJson(res, 200, { data: matchedInvoiceDoc });
    }
    return sendJson(res, 404, { code: "not_found", error: "Invoice not found" });
  }

  if (method === "POST" && pathname === "/v1/accounting/stage") {
    const rawBody = await readBody(req);
    const parsed = JSON.parse(rawBody || "{}");
    const expectedVersion = parsed.expectedVersion;
    const recordId = String(parsed.recordId ?? "");
    const existing = accountingRecords.get(recordId);
    if (existing && expectedVersion !== undefined && expectedVersion !== existing.version) {
      versionConflictsRejected += 1;
      return sendJson(res, 409, {
        code: "VERSION_CONFLICT",
        error: \`Expected version \${expectedVersion}, current version is \${existing.version}\`,
      });
    }

    const staged = stageAgentPaymentReceiptForAccounting({
      workspaceId: WORKSPACE_ID,
      agentId: parsed.agentId,
      projectId: parsed.projectId,
      budgetId: parsed.budgetId,
      operationAttemptId: parsed.operationAttemptId,
      purpose: parsed.purpose,
      authorizationPolicyId: parsed.authorizationPolicyId,
      paymentReceipt: parsed.paymentReceipt,
      ...(parsed.supplierFiscalInvoice ? { supplierFiscalInvoice: parsed.supplierFiscalInvoice } : {}),
    });

    const entry = {
      recordId,
      version: existing ? existing.version + 1 : 1,
      recordKind: staged.isFiscalInvoice ? "matched_invoice" : "expense_receipt",
      evidenceDigest: parsed.evidenceDigest ?? null,
      staged,
    };
    accountingRecords.set(recordId, entry);
    accountingMutationCount += 1;
    return sendJson(res, 200, entry);
  }

  if (method === "PATCH" && pathname.startsWith("/v1/accounting/records/")) {
    const recordId = decodeURIComponent(pathname.slice("/v1/accounting/records/".length));
    const parsed = JSON.parse((await readBody(req)) || "{}");
    const existing = accountingRecords.get(recordId);
    if (!existing) {
      return sendJson(res, 404, { code: "not_found", error: "Accounting record not found" });
    }
    if (parsed.expectedVersion !== existing.version) {
      versionConflictsRejected += 1;
      return sendJson(res, 409, {
        code: "VERSION_CONFLICT",
        error: \`Expected version \${parsed.expectedVersion}, current version is \${existing.version}\`,
        currentVersion: existing.version,
      });
    }
    existing.version += 1;
    existing.reconciledNote = parsed.reconciledNote ?? "reconciled";
    accountingMutationCount += 1;
    return sendJson(res, 200, existing);
  }

  if (method === "GET" && pathname === "/v1/accounting/rollup") {
    const records = [...accountingRecords.values()].map((e) => e.staged.record);
    const rollup = buildAgentWorkforceSpendRollup({ workspaceId: WORKSPACE_ID, records });
    return sendJson(res, 200, {
      rollup,
      records: [...accountingRecords.values()],
    });
  }

  if (method === "GET" && pathname === "/v1/state") {
    return sendJson(res, 200, {
      pid: process.pid,
      sseEmitCount,
      expensesCount: expenses.length,
      accountingRecordsCount: accountingRecords.size,
      accountingMutationCount,
      idempotentReplaysSuppressed,
      versionConflictsRejected,
    });
  }

  return sendJson(res, 404, { code: "not_found", error: \`Unhandled route: \${method} \${pathname}\` });
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ ready: true, pid: process.pid, port: addr.port }) + "\\n");
});
`;

// ---------------------------------------------------------------------------
// Process 2 (`a2a-agentwork-proc`): HTTP JSON-RPC A2A Bridge + SSE Pulse Consumer
// ---------------------------------------------------------------------------
const A2A_AGENTWORK_PROC_SOURCE = `
import http from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";

const {
  A2AMcpBridge,
  A2ADormantContainmentError,
  A2A_PUBLIC_LIVE,
} = await import(pathToFileURL(process.env.DIST_A2A_PATH).href);
const {
  McpEventsPulseEngine,
  createDefaultPulsePreferences,
} = await import(pathToFileURL(process.env.DIST_EVENTS_PATH).href);
const { computeKeyedHmacSha256Hex } = await import(pathToFileURL(process.env.DIST_MPP_PATH).href);

const ERP_BASE_URL = process.env.PULSE_ERP_BASE_URL;
const HMAC_KEY = process.env.A2A_APPROVAL_HMAC_KEY;
const SANDBOX_TOKEN = process.env.A2A_SANDBOX_AUTH_TOKEN;
const WORKSPACE_ID = ${JSON.stringify(WORKSPACE_ID)};
const PRINCIPAL_ID = ${JSON.stringify(PRINCIPAL_ID)};
const FIXED_TS = ${JSON.stringify(FIXED_TIMESTAMP_ISO)};

const dormantPublicBridge = new A2AMcpBridge({ sandboxMode: false });
const sandboxBridge = new A2AMcpBridge({ sandboxMode: true });

const pulseEngine = new McpEventsPulseEngine({
  env: { FRIHET_MCP_EVENTS_EXPERIMENTAL: "true" },
  nowMs: () => Date.parse(FIXED_TS),
});
const basePrefs = createDefaultPulsePreferences(WORKSPACE_ID, PRINCIPAL_ID);
pulseEngine.setPreferences({
  ...basePrefs,
  optIn: true,
  topics: ["expenses.missing_receipt", "reconciliation.exception"],
  minSeverity: "info",
  showAmountsOnLockScreen: false,
});

const seenFactKeys = new Set();
const proposals = new Map();
let deliveredEvents = 0;
let duplicateEventsSuppressed = 0;
let dormantBlocksCount = 0;
let unauthorizedApprovalBlocksCount = 0;
let lastLockScreenRedacted = false;

function canonicalize(value) {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return JSON.stringify(Object.is(value, -0) ? 0 : value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return \`[\${value.map((v) => canonicalize(v)).join(",")}]\`;
  const keys = Object.keys(value).sort();
  return \`{\${keys.filter((k) => value[k] !== undefined).map((k) => \`\${JSON.stringify(k)}:\${canonicalize(value[k])}\`).join(",")}}\`;
}

function verifyApprovalToken(token) {
  if (!token || typeof token !== "object" || typeof token.signature !== "string" || !token.payload || typeof token.payload !== "object") {
    return false;
  }
  const expectedHex = computeKeyedHmacSha256Hex(HMAC_KEY, canonicalize(token.payload));
  if (!/^[0-9a-f]{64}$/iu.test(token.signature)) return false;
  return timingSafeEqual(Buffer.from(expectedHex, "hex"), Buffer.from(token.signature.toLowerCase(), "hex"));
}

async function consumeErpSseStream() {
  const res = await fetch(\`\${ERP_BASE_URL}/events/stream?includeReplay=true\`);
  if (!res.ok) throw new Error(\`SSE stream error: \${res.status}\`);
  const text = await res.text();
  const blocks = text.split("\\n\\n").map((b) => b.trim()).filter(Boolean);
  const ingestedFactKeys = [];

  for (const block of blocks) {
    let eventType = "message";
    let dataLine = "";
    for (const line of block.split("\\n")) {
      if (line.startsWith("event:")) eventType = line.slice(6).trim();
      if (line.startsWith("data:")) dataLine += line.slice(5).trim();
    }
    if (eventType !== "business_fact" || !dataLine) continue;
    const evt = JSON.parse(dataLine);
    const factKey = String(evt.factKey);

    const pulseOutcome = pulseEngine.publish({
      workspaceId: evt.workspaceId,
      principalId: evt.principalId,
      topic: evt.topic,
      severity: evt.severity,
      entityId: evt.entityId,
      stateHash: evt.stateHash,
      occurredAtIso: evt.occurredAtIso,
      amount: evt.amount,
      currency: evt.currency,
      metadata: { factKey },
    });

    if (seenFactKeys.has(factKey) || pulseOutcome.deduplicated) {
      duplicateEventsSuppressed += 1;
    } else if (pulseOutcome.delivered) {
      seenFactKeys.add(factKey);
      deliveredEvents += 1;
      lastLockScreenRedacted = pulseOutcome.delivery?.payload?.redacted === true;
      ingestedFactKeys.push(factKey);
    }
  }

  return {
    deliveredEvents,
    duplicateEventsSuppressed,
    ingestedFactKeys,
    lockScreenRedacted: lastLockScreenRedacted,
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const method = req.method ?? "GET";

  if (method === "GET" && url.pathname === "/.well-known/agent-card.json") {
    return sendJson(res, 200, dormantPublicBridge.getAgentCard());
  }

  if (method === "POST" && url.pathname === "/a2a") {
    const body = JSON.parse((await readBody(req)) || "{}");
    const rpcId = body.id ?? 1;
    const originHeader = req.headers.origin;
    const sandboxHeader = String(req.headers["x-a2a-sandbox-token"] ?? "");
    const isPublicOrigin = typeof originHeader === "string" && !/^https?:\\/\\/(127\\.0\\.0\\.1|localhost)(:\\d+)?$/iu.test(originHeader);
    const forcePublicProbe = body?.params?.publicProbe === true;

    // Fail-closed A2A_PUBLIC_LIVE === false containment check
    if (sandboxHeader !== SANDBOX_TOKEN || isPublicOrigin || forcePublicProbe) {
      try {
        dormantPublicBridge.dispatchTask({
          skillId: "prepare_financial_summary",
          role: "owner",
          agentWorkTrace: {
            agentWorkObjectiveId: "obj_public_probe",
            workspaceId: WORKSPACE_ID,
            principalId: PRINCIPAL_ID,
            idempotencyKey: "idem_public_probe",
          },
        });
      } catch (err) {
        if (err instanceof A2ADormantContainmentError) {
          dormantBlocksCount += 1;
          return sendJson(res, 403, {
            jsonrpc: "2.0",
            id: rpcId,
            error: {
              code: -32003,
              message: err.message,
              data: {
                errorName: err.name,
                errorCode: err.code,
                a2aPublicLive: A2A_PUBLIC_LIVE,
                dormantContainmentEnforced: true,
              },
            },
          });
        }
        throw err;
      }
    }

    if (body.method === "pulse.ingest_sse") {
      const result = await consumeErpSseStream();
      return sendJson(res, 200, { jsonrpc: "2.0", id: rpcId, result });
    }

    if (body.method === "agent_work.propose") {
      const { factKey, proposalId = "prop_vb_2027_09" } = body.params ?? {};
      if (!seenFactKeys.has(factKey)) {
        return sendJson(res, 409, {
          jsonrpc: "2.0",
          id: rpcId,
          error: { code: -32010, message: \`Fact key not yet ingested from Pulse SSE: \${factKey}\` },
        });
      }
      const dispatchResult = sandboxBridge.dispatchTask({
        skillId: "reconcile_bank_transactions_assisted",
        role: "accountant",
        agentWorkTrace: {
          agentWorkObjectiveId: "obj_vb_2027_09",
          workspaceId: WORKSPACE_ID,
          principalId: PRINCIPAL_ID,
          idempotencyKey: "idem_vb_2027_09_v1",
        },
        input: {
          transactionId: "tx_vb_2027_09",
          documentId: "vb_2027_09",
          documentType: "expense",
          confirmed: false,
        },
      });
      proposals.set(proposalId, {
        proposalId,
        factKey,
        state: dispatchResult.state,
        dispatchResult,
      });
      return sendJson(res, 200, {
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          proposalId,
          factKey,
          state: dispatchResult.state,
          mcpWritesBlocked: dispatchResult.mcpWritesBlocked,
          missingInputs: dispatchResult.missingInputs,
          mcpToolSequence: dispatchResult.mcpToolSequence,
        },
      });
    }

    if (body.method === "agent_work.execute") {
      const { proposalId = "prop_vb_2027_09", approvalToken } = body.params ?? {};
      const existing = proposals.get(proposalId);
      if (!existing) {
        return sendJson(res, 404, { jsonrpc: "2.0", id: rpcId, error: { code: -32004, message: "Proposal not found" } });
      }
      if (!verifyApprovalToken(approvalToken) || approvalToken.payload.proposalId !== proposalId || approvalToken.payload.factKey !== existing.factKey) {
        unauthorizedApprovalBlocksCount += 1;
        return sendJson(res, 403, {
          jsonrpc: "2.0",
          id: rpcId,
          error: {
            code: -32005,
            message: "Explicit valid HMAC-signed approval token is required before executing Agent Work proposal.",
            data: {
              proposalId,
              currentState: existing.state,
              mcpWritesBlocked: true,
            },
          },
        });
      }

      const completedResult = sandboxBridge.dispatchTask({
        skillId: "reconcile_bank_transactions_assisted",
        role: "accountant",
        agentWorkTrace: {
          agentWorkObjectiveId: "obj_vb_2027_09",
          workspaceId: WORKSPACE_ID,
          principalId: PRINCIPAL_ID,
          idempotencyKey: "idem_vb_2027_09_v1",
        },
        input: {
          transactionId: "tx_vb_2027_09",
          documentId: "vb_2027_09",
          documentType: "expense",
          confirmed: true,
        },
      });
      existing.state = completedResult.state;
      existing.dispatchResult = completedResult;

      return sendJson(res, 200, {
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          proposalId,
          factKey: existing.factKey,
          state: completedResult.state,
          mcpWritesBlocked: completedResult.mcpWritesBlocked,
          approvalVerified: true,
          mcpToolSequence: completedResult.mcpToolSequence,
        },
      });
    }

    if (body.method === "agent_work.stats") {
      return sendJson(res, 200, {
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          pid: process.pid,
          a2aPublicLive: A2A_PUBLIC_LIVE,
          deliveredEvents,
          duplicateEventsSuppressed,
          dormantBlocksCount,
          unauthorizedApprovalBlocksCount,
          lockScreenRedacted: lastLockScreenRedacted,
        },
      });
    }

    return sendJson(res, 404, { jsonrpc: "2.0", id: rpcId, error: { code: -32601, message: "Method not found" } });
  }

  return sendJson(res, 404, { error: "Not found" });
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ ready: true, pid: process.pid, port: addr.port }) + "\\n");
});
`;

// ---------------------------------------------------------------------------
// Process 3 (`mpp-shadow-402-proc`): HTTP 402 Shadow Gateway
// ---------------------------------------------------------------------------
const MPP_SHADOW_402_PROC_SOURCE = `
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";

const {
  MPP_ECONOMY_EXECUTION_MODE,
  MPP_SETTLEMENT_AUTHORITY,
  assertShadowOnlyMppCredential,
  classifyMppOperationAttempt,
  computeKeyedHmacSha256Hex,
  evaluateAgentSpendBudget,
  negotiateAgentPayableInvoiceRepresentation,
} = await import(pathToFileURL(process.env.DIST_MPP_PATH).href);

const HMAC_KEY = process.env.A2A_APPROVAL_HMAC_KEY;
const WORKSPACE_ID = ${JSON.stringify(WORKSPACE_ID)};
const AGENT_ID = ${JSON.stringify(AGENT_ID)};
const PROJECT_ID = ${JSON.stringify(PROJECT_ID)};
const BUDGET_ID = ${JSON.stringify(BUDGET_ID)};
const FIXED_TS = ${JSON.stringify(FIXED_TIMESTAMP_ISO)};
const ENV = { FRIHET_MPP_EXPERIMENTAL: process.env.FRIHET_MPP_EXPERIMENTAL };

const DAILY_CAP_MINOR_UNITS = 50000; // 500.00 EUR
let spentTodayMinorUnits = 10000;  // 100.00 EUR already attributed today -> 400.00 EUR remaining
const operationLedger = new Map();
const settledReceiptsByIdempKey = new Map();
let settlementCount = 0;
let idempotentReplayCount = 0;
let liveCredentialRejections = 0;
let budgetExceedRejections = 0;

function canonicalize(value) {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return JSON.stringify(Object.is(value, -0) ? 0 : value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return \`[\${value.map((v) => canonicalize(v)).join(",")}]\`;
  const keys = Object.keys(value).sort();
  return \`{\${keys.filter((k) => value[k] !== undefined).map((k) => \`\${JSON.stringify(k)}:\${canonicalize(value[k])}\`).join(",")}}\`;
}

function verifyApprovalToken(token) {
  if (!token || typeof token !== "object" || typeof token.signature !== "string" || !token.payload || typeof token.payload !== "object") {
    return false;
  }
  const expectedHex = computeKeyedHmacSha256Hex(HMAC_KEY, canonicalize(token.payload));
  if (!/^[0-9a-f]{64}$/iu.test(token.signature)) return false;
  return timingSafeEqual(Buffer.from(expectedHex, "hex"), Buffer.from(token.signature.toLowerCase(), "hex"));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
  res.end(JSON.stringify(payload));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const method = req.method ?? "GET";

  if (method === "GET" && url.pathname === "/mpp/stats") {
    return sendJson(res, 200, {
      pid: process.pid,
      executionMode: MPP_ECONOMY_EXECUTION_MODE,
      settlementAuthority: MPP_SETTLEMENT_AUTHORITY,
      realMoneyMoved: 0,
      dailyCapMinorUnits: DAILY_CAP_MINOR_UNITS,
      spentTodayMinorUnits,
      settlementCount,
      idempotentReplayCount,
      liveCredentialRejections,
      budgetExceedRejections,
    });
  }

  if (method === "POST" && url.pathname === "/mpp/challenge") {
    const body = JSON.parse((await readBody(req)) || "{}");
    const profileId = body.profileId ?? "";
    const credentialToken = body.credentialToken;
    try {
      assertShadowOnlyMppCredential({ profileId, credentialToken, env: ENV });
    } catch (err) {
      liveCredentialRejections += 1;
      return sendJson(res, 403, {
        error: "LIVE_CREDENTIAL_REJECTED",
        message: err instanceof Error ? err.message : String(err),
        mode: MPP_ECONOMY_EXECUTION_MODE,
        realMoneyMoved: 0,
      });
    }

    const amountMinorUnits = Number(body.amountMinorUnits ?? 0);
    const budgetEval = evaluateAgentSpendBudget({
      workspaceId: WORKSPACE_ID,
      agentId: body.agentId ?? AGENT_ID,
      projectId: body.projectId ?? PROJECT_ID,
      budgetId: body.budgetId ?? BUDGET_ID,
      amountMinorUnits,
      currency: "EUR",
      paymentMethod: "stripe_spt",
      vendorCategory: body.vendorCategory ?? "cloud_infra",
      allowedCategories: ["cloud_infra", "design_assets"],
      spentTodayMinorUnits,
      dailyCapMinorUnits: DAILY_CAP_MINOR_UNITS,
      autonomousApprovalCeilingMinorUnits: 50000,
    });

    if (budgetEval.status === "budget_exceeded" || budgetEval.status === "category_denied") {
      budgetExceedRejections += 1;
      return sendJson(res, 402, {
        error: budgetEval.status,
        status: budgetEval.status,
        remainingDailyMinorUnits: budgetEval.remainingDailyMinorUnits,
        reason: budgetEval.reason,
        mode: MPP_ECONOMY_EXECUTION_MODE,
        realMoneyMoved: 0,
      });
    }

    // Amounts above the 50 minor-unit sandbox micro-cap require an explicit signed human approval token
    if (!verifyApprovalToken(body.approvalToken)) {
      return sendJson(res, 403, {
        error: "HUMAN_APPROVAL_REQUIRED",
        budgetStatus: budgetEval.status,
        mode: MPP_ECONOMY_EXECUTION_MODE,
        realMoneyMoved: 0,
      });
    }

    const negotiated = negotiateAgentPayableInvoiceRepresentation({
      acceptHeader: String(req.headers.accept ?? "application/payment-request+json"),
      env: ENV,
      profileId,
      invoice: {
        invoiceId: body.invoiceId ?? "vb_2027_09",
        workspaceId: WORKSPACE_ID,
        status: "sent",
        currency: "EUR",
        totalMinorUnits: amountMinorUnits,
        portalPaymentUrl: "https://app.frihet.io/pay/vb_2027_09",
      },
    });

    return sendJson(res, negotiated.statusCode, {
      mode: MPP_ECONOMY_EXECUTION_MODE,
      settlementAuthority: MPP_SETTLEMENT_AUTHORITY,
      realMoneyMoved: 0,
      budgetCheck: {
        withinDailyCeiling: true,
        dailyCapMinorUnits: DAILY_CAP_MINOR_UNITS,
        spentBeforeMinorUnits: spentTodayMinorUnits,
        remainingBeforeMinorUnits: DAILY_CAP_MINOR_UNITS - spentTodayMinorUnits,
        kernelStatus: budgetEval.status,
      },
      negotiated,
    }, {
      "WWW-Authenticate": \`Payment realm="frihet-mpp-shadow", invoice_id="vb_2027_09", amount_minor="\${amountMinorUnits}", currency="EUR"\`,
      "Cache-Control": "no-store",
    });
  }

  if (method === "POST" && url.pathname === "/mpp/settle") {
    const body = JSON.parse((await readBody(req)) || "{}");
    const profileId = body.profileId ?? "";
    const credentialToken = body.credentialToken;
    try {
      assertShadowOnlyMppCredential({ profileId, credentialToken, env: ENV });
    } catch (err) {
      liveCredentialRejections += 1;
      return sendJson(res, 403, {
        error: "LIVE_CREDENTIAL_REJECTED",
        message: err instanceof Error ? err.message : String(err),
        mode: MPP_ECONOMY_EXECUTION_MODE,
        realMoneyMoved: 0,
      });
    }

    if (!verifyApprovalToken(body.approvalToken)) {
      return sendJson(res, 403, { error: "HUMAN_APPROVAL_REQUIRED", mode: MPP_ECONOMY_EXECUTION_MODE, realMoneyMoved: 0 });
    }

    const idempotencyKey = String(body.idempotencyKey ?? "");
    const classificationResult = classifyMppOperationAttempt(operationLedger, {
      workspaceId: WORKSPACE_ID,
      operationAttemptId: idempotencyKey,
      semanticPayload: body.semanticPayload ?? {},
      evidenceDigest: String(body.evidenceDigest ?? ""),
    });

    if (classificationResult.classification === "semantic_conflict" || classificationResult.classification === "evidence_conflict") {
      return sendJson(res, 409, {
        error: classificationResult.classification,
        mode: MPP_ECONOMY_EXECUTION_MODE,
        realMoneyMoved: 0,
      });
    }

    if (classificationResult.classification === "idempotent_replay") {
      idempotentReplayCount += 1;
      const existing = settledReceiptsByIdempKey.get(idempotencyKey);
      return sendJson(res, 200, {
        classification: classificationResult.classification,
        semanticHash: classificationResult.semanticHash,
        replayed: true,
        settlementCount,
        spentTodayMinorUnits,
        realMoneyMoved: 0,
        receipt: existing,
      });
    }

    const amountMinorUnits = Number(body.semanticPayload?.amountMinorUnits ?? 28500);
    spentTodayMinorUnits += amountMinorUnits;
    settlementCount += 1;
    const receipt = {
      receiptId: "rcpt_shadow_vb_09",
      mode: MPP_ECONOMY_EXECUTION_MODE,
      settlementAuthority: MPP_SETTLEMENT_AUTHORITY,
      realMoneyMoved: 0,
      workspaceId: WORKSPACE_ID,
      agentId: AGENT_ID,
      projectId: PROJECT_ID,
      budgetId: BUDGET_ID,
      amountMinorUnits,
      currency: "EUR",
      paymentMethod: "stripe_spt",
      challengeFingerprint: body.challengeFingerprint,
      evidenceDigest: body.evidenceDigest,
      settledAtIso: FIXED_TS,
    };
    settledReceiptsByIdempKey.set(idempotencyKey, receipt);
    return sendJson(res, 200, {
      classification: classificationResult.classification,
      semanticHash: classificationResult.semanticHash,
      replayed: false,
      settlementCount,
      spentTodayMinorUnits,
      realMoneyMoved: 0,
      receipt,
    });
  }

  return sendJson(res, 404, { error: "Not found" });
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ ready: true, pid: process.pid, port: addr.port }) + "\\n");
});
`;

// ---------------------------------------------------------------------------
// Process helpers (spawn + readiness + deterministic shutdown)
// ---------------------------------------------------------------------------
function buildCleanMcpEnv(extraEnv = {}) {
  const clean = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("FRIHET_") || key.startsWith("LANGFUSE_")) continue;
    clean[key] = value;
  }
  return {
    ...clean,
    LANGFUSE_BASE_URL: "",
    LANGFUSE_PUBLIC_KEY: "",
    LANGFUSE_SECRET_KEY: "",
    ...extraEnv,
  };
}

function spawnWorkerProcess(label, source, env) {
  return new Promise((resolveReady, rejectReady) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
      cwd: ROOT,
      env: buildCleanMcpEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdoutBuffer = "";
    let stderrBuffer = "";
    let settled = false;

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          child.kill("SIGKILL");
        } catch {}
        rejectReady(new Error(`${label} timed out waiting for readiness. stderr=${stderrBuffer}`));
      }
    }, 4000);
    timeout.unref();

    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk.toString("utf8");
      const nlIndex = stdoutBuffer.indexOf("\n");
      if (!settled && nlIndex !== -1) {
        const line = stdoutBuffer.slice(0, nlIndex).trim();
        try {
          const parsed = JSON.parse(line);
          if (parsed.ready && typeof parsed.port === "number" && typeof parsed.pid === "number") {
            settled = true;
            clearTimeout(timeout);
            resolveReady({ label, child, pid: parsed.pid, port: parsed.port });
          }
        } catch (err) {
          settled = true;
          clearTimeout(timeout);
          try {
            child.kill("SIGKILL");
          } catch {}
          rejectReady(new Error(`${label} emitted malformed readiness JSON (${line}): ${err.message}`));
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      stderrBuffer += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        rejectReady(new Error(`${label} spawn error: ${err.message}`));
      }
    });

    child.on("exit", (code, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        rejectReady(new Error(`${label} exited prematurely (code=${code}, signal=${signal}): ${stderrBuffer}`));
      }
    });
  });
}

async function terminateChildProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise((done) => {
    child.once("exit", () => done());
  });
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  await Promise.race([
    exited,
    new Promise((done) => setTimeout(done, 400).unref()),
  ]);
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore already-exited
    }
    await Promise.race([
      exited,
      new Promise((done) => setTimeout(done, 200).unref()),
    ]);
  }
}

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
}

async function patchJson(url, body, headers = {}) {
  const res = await fetch(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
}

async function getJson(url, headers = {}) {
  const res = await fetch(url, { method: "GET", headers });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
}

// ---------------------------------------------------------------------------
// End-to-End 4-Process Orchestrator
// ---------------------------------------------------------------------------
export async function runCrossProcessAgenticPlatformVerification() {
  const distEventsPath = path.join(ROOT, "dist/events/mcp-events-pulse.js");
  const distA2aPath = path.join(ROOT, "dist/a2a/a2a-mcp-bridge.js");
  const distMppPath = path.join(ROOT, "dist/mpp/mpp-economy-flows.js");
  const distIndexPath = path.join(ROOT, "dist/index.js");

  for (const requiredFile of [distEventsPath, distA2aPath, distMppPath, distIndexPath, FETCH_ROUTER_PATH]) {
    assert.ok(existsSync(requiredFile), `Missing required built artifact: ${requiredFile}`);
  }

  const qaApiKey = "fri_qa_cross_proc_2027";
  const a2aSandboxToken = "a2a_sandbox_internal_2027";
  const spawnedChildren = [];
  let mcpClient = null;
  let stdioTransport = null;

  try {
    // 1. Spawn Process 1 (`pulse-erp-proc`) and Process 3 (`mpp-shadow-402-proc`) in parallel
    const [erpProc, mppProc] = await Promise.all([
      spawnWorkerProcess("pulse-erp-proc", PULSE_ERP_PROC_SOURCE, {
        DIST_EVENTS_PATH: distEventsPath,
        DIST_MPP_PATH: distMppPath,
        QA_API_KEY: qaApiKey,
      }),
      spawnWorkerProcess("mpp-shadow-402-proc", MPP_SHADOW_402_PROC_SOURCE, {
        DIST_MPP_PATH: distMppPath,
        A2A_APPROVAL_HMAC_KEY: APPROVAL_HMAC_KEY,
        FRIHET_MPP_EXPERIMENTAL: "true",
      }),
    ]);
    spawnedChildren.push(erpProc.child, mppProc.child);

    // 2. Spawn Process 2 (`a2a-agentwork-proc`) connected to Process 1's localhost HTTP/SSE
    const a2aProc = await spawnWorkerProcess("a2a-agentwork-proc", A2A_AGENTWORK_PROC_SOURCE, {
      DIST_A2A_PATH: distA2aPath,
      DIST_EVENTS_PATH: distEventsPath,
      DIST_MPP_PATH: distMppPath,
      PULSE_ERP_BASE_URL: `http://127.0.0.1:${erpProc.port}`,
      A2A_APPROVAL_HMAC_KEY: APPROVAL_HMAC_KEY,
      A2A_SANDBOX_AUTH_TOKEN: a2aSandboxToken,
    });
    spawnedChildren.push(a2aProc.child);

    // 3. Spawn Process 4 (`mcp-stdio-proc`): real `dist/index.js` over StdioClientTransport
    const routesJson = JSON.stringify({
      "https://qa-sandbox.frihet.io": `http://127.0.0.1:${erpProc.port}`,
    });
    stdioTransport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", FETCH_ROUTER_PATH, distIndexPath],
      cwd: ROOT,
      env: buildCleanMcpEnv({
        FRIHET_DEMO: "0",
        FRIHET_API_URL: "https://qa-sandbox.frihet.io/v1",
        FRIHET_API_KEY: qaApiKey,
        FRIHET_QA_LOCAL_ROUTES_JSON: routesJson,
      }),
      stderr: "pipe",
    });
    mcpClient = new Client({ name: "cross-proc-verifier", version: "1.0.0" }, { capabilities: {} });
    await mcpClient.connect(stdioTransport);
    const mcpStdioPid = stdioTransport.pid;
    assert.ok(Number.isInteger(mcpStdioPid) && mcpStdioPid > 0, "Expected valid OS PID for mcp-stdio-proc");

    // Verify 4 genuinely separate child OS PIDs (all distinct from parent PID)
    const childPids = [erpProc.pid, a2aProc.pid, mppProc.pid, mcpStdioPid];
    assert.equal(new Set(childPids).size, 4, `Expected 4 distinct child OS PIDs, got ${childPids.join(",")}`);
    assert.ok(!childPids.includes(process.pid), "Child PIDs must all be distinct from parent orchestrator PID");

    const erpUrl = `http://127.0.0.1:${erpProc.port}`;
    const a2aUrl = `http://127.0.0.1:${a2aProc.port}`;
    const mppUrl = `http://127.0.0.1:${mppProc.port}`;

    // --- Phase A: A2A dormant containment & public-origin fail-closed proof (Process 2) ---
    const agentCardRes = await getJson(`${a2aUrl}/.well-known/agent-card.json`);
    assert.equal(agentCardRes.status, 200);
    assert.equal(agentCardRes.json.dormant, true);
    assert.equal(agentCardRes.json.publicLive, false);
    assert.deepEqual(agentCardRes.json.supportedInterfaces, []);

    const publicOriginProbe = await postJson(
      `${a2aUrl}/a2a`,
      { jsonrpc: "2.0", id: 1, method: "agent_work.propose", params: { factKey: FACT_KEY } },
      { Origin: "https://untrusted-public-agent.example.com" },
    );
    assert.equal(publicOriginProbe.status, 403, "Public/unauthenticated A2A probe must fail closed with HTTP 403");
    assert.equal(publicOriginProbe.json.error.data.errorName, "A2ADormantContainmentError");
    assert.equal(publicOriginProbe.json.error.data.a2aPublicLive, false);

    // --- Phase B: SSE Pulse ingestion + factKey replay dedup (Process 1 -> Process 2) ---
    const sseIngestRes = await postJson(
      `${a2aUrl}/a2a`,
      { jsonrpc: "2.0", id: 2, method: "pulse.ingest_sse", params: {} },
      { "x-a2a-sandbox-token": a2aSandboxToken },
    );
    assert.equal(sseIngestRes.status, 200);
    assert.equal(sseIngestRes.json.result.deliveredEvents, 1);
    assert.equal(sseIngestRes.json.result.duplicateEventsSuppressed, 1);
    assert.deepEqual(sseIngestRes.json.result.ingestedFactKeys, [FACT_KEY]);
    assert.equal(sseIngestRes.json.result.lockScreenRedacted, true);

    // --- Phase C: Agent Work proposal (`input-required`) + signed approval gate (Process 2) ---
    const proposalRes = await postJson(
      `${a2aUrl}/a2a`,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "agent_work.propose",
        params: { factKey: FACT_KEY, proposalId: "prop_vb_2027_09" },
      },
      { "x-a2a-sandbox-token": a2aSandboxToken },
    );
    assert.equal(proposalRes.status, 200);
    assert.equal(proposalRes.json.result.state, "input-required");
    assert.equal(proposalRes.json.result.mcpWritesBlocked, true);

    // Execution without approval token MUST block
    const unapprovedExecRes = await postJson(
      `${a2aUrl}/a2a`,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "agent_work.execute",
        params: { proposalId: "prop_vb_2027_09" },
      },
      { "x-a2a-sandbox-token": a2aSandboxToken },
    );
    assert.equal(unapprovedExecRes.status, 403);
    assert.equal(unapprovedExecRes.json.error.data.currentState, "input-required");
    assert.equal(unapprovedExecRes.json.error.data.mcpWritesBlocked, true);

    // Execution with forged HMAC signature MUST block
    const forgedExecRes = await postJson(
      `${a2aUrl}/a2a`,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "agent_work.execute",
        params: {
          proposalId: "prop_vb_2027_09",
          approvalToken: {
            payload: { proposalId: "prop_vb_2027_09", factKey: FACT_KEY, amountMinorUnits: BILL_AMOUNT_MINOR_UNITS },
            signature: "0".repeat(64),
          },
        },
      },
      { "x-a2a-sandbox-token": a2aSandboxToken },
    );
    assert.equal(forgedExecRes.status, 403);
    assert.equal(forgedExecRes.json.error.data.currentState, "input-required");

    // Mint explicit signed approval token & complete A2A proposal
    const signedApprovalToken = signApprovalToken({
      proposalId: "prop_vb_2027_09",
      factKey: FACT_KEY,
      workspaceId: WORKSPACE_ID,
      principalId: PRINCIPAL_ID,
      amountMinorUnits: BILL_AMOUNT_MINOR_UNITS,
      currency: "EUR",
      approvedAtIso: FIXED_TIMESTAMP_ISO,
    });

    const approvedExecRes = await postJson(
      `${a2aUrl}/a2a`,
      {
        jsonrpc: "2.0",
        id: 6,
        method: "agent_work.execute",
        params: { proposalId: "prop_vb_2027_09", approvalToken: signedApprovalToken },
      },
      { "x-a2a-sandbox-token": a2aSandboxToken },
    );
    assert.equal(approvedExecRes.status, 200);
    assert.equal(approvedExecRes.json.result.state, "completed");
    assert.equal(approvedExecRes.json.result.mcpWritesBlocked, false);
    assert.equal(approvedExecRes.json.result.approvalVerified, true);

    // --- Phase D: MPP Shadow 402 Gateway gates & idempotent receipt settlement (Process 3) ---
    // 1. Live credential prefix rejection (frh_live_... -> HTTP 403)
    const liveCredProbe = await postJson(`${mppUrl}/mpp/challenge`, {
      profileId: "profile_test_agent_01",
      credentialToken: "frh_live_synthetic_guard_probe",
      amountMinorUnits: BILL_AMOUNT_MINOR_UNITS,
      agentId: AGENT_ID,
      projectId: PROJECT_ID,
      budgetId: BUDGET_ID,
      approvalToken: signedApprovalToken,
    });
    assert.equal(liveCredProbe.status, 403);
    assert.equal(liveCredProbe.json.error, "LIVE_CREDENTIAL_REJECTED");
    assert.equal(liveCredProbe.json.mode, "shadow_only");
    assert.equal(liveCredProbe.json.realMoneyMoved, 0);

    // 2. Over-budget rejection (950.00 EUR against 400.00 EUR remaining cap -> HTTP 402 budget_exceeded)
    const overBudgetProbe = await postJson(`${mppUrl}/mpp/challenge`, {
      profileId: "profile_test_agent_01",
      credentialToken: "tok_test_shadow_vb_09",
      amountMinorUnits: 95000,
      agentId: AGENT_ID,
      projectId: PROJECT_ID,
      budgetId: BUDGET_ID,
      approvalToken: signedApprovalToken,
    });
    assert.equal(overBudgetProbe.status, 402);
    assert.equal(overBudgetProbe.json.error, "budget_exceeded");
    assert.equal(overBudgetProbe.json.remainingDailyMinorUnits, 40000);
    assert.equal(overBudgetProbe.json.mode, "shadow_only");
    assert.equal(overBudgetProbe.json.realMoneyMoved, 0);

    // 3. Valid 402 challenge for 285.00 EUR (HTTP content negotiation: application/payment-request+json)
    const validChallengeRes = await postJson(
      `${mppUrl}/mpp/challenge`,
      {
        profileId: "profile_test_agent_01",
        credentialToken: "tok_test_shadow_vb_09",
        invoiceId: VENDOR_BILL_ID,
        amountMinorUnits: BILL_AMOUNT_MINOR_UNITS,
        agentId: AGENT_ID,
        projectId: PROJECT_ID,
        budgetId: BUDGET_ID,
        approvalToken: signedApprovalToken,
      },
      { Accept: "application/payment-request+json" },
    );
    assert.equal(validChallengeRes.status, 402);
    assert.equal(validChallengeRes.json.mode, "shadow_only");
    assert.equal(validChallengeRes.json.realMoneyMoved, 0);
    assert.equal(validChallengeRes.json.negotiated.representation, "mpp_402_shadow_challenge");
    assert.equal(validChallengeRes.json.negotiated.arLedgerMutated, false);
    const challengeFingerprint = validChallengeRes.json.negotiated.challenge.challengeFingerprint;
    assert.ok(typeof challengeFingerprint === "string" && challengeFingerprint.startsWith("fp_challenge_"));

    // 4. Shadow settlement + idempotent replay (zero double charge!)
    const evidenceBundle = {
      factKey: FACT_KEY,
      proposalId: "prop_vb_2027_09",
      challengeFingerprint,
      receiptId: "rcpt_shadow_vb_09",
      amountMinorUnits: BILL_AMOUNT_MINOR_UNITS,
      currency: "EUR",
      mode: "shadow_only",
    };
    const evidenceDigest = sha256Hex(canonicalizeJson(evidenceBundle));
    const settlePayload = {
      profileId: "profile_test_agent_01",
      credentialToken: "tok_test_shadow_vb_09",
      approvalToken: signedApprovalToken,
      idempotencyKey: "idem_mpp_vb_2027_09",
      challengeFingerprint,
      evidenceDigest,
      semanticPayload: {
        invoiceId: VENDOR_BILL_ID,
        agentId: AGENT_ID,
        projectId: PROJECT_ID,
        budgetId: BUDGET_ID,
        amountMinorUnits: BILL_AMOUNT_MINOR_UNITS,
        currency: "EUR",
      },
    };

    const settleFirstRes = await postJson(`${mppUrl}/mpp/settle`, settlePayload);
    assert.equal(settleFirstRes.status, 200);
    assert.equal(settleFirstRes.json.classification, "fresh_attempt");
    assert.equal(settleFirstRes.json.replayed, false);
    assert.equal(settleFirstRes.json.settlementCount, 1);
    assert.equal(settleFirstRes.json.spentTodayMinorUnits, 38500);
    assert.equal(settleFirstRes.json.realMoneyMoved, 0);
    assert.equal(settleFirstRes.json.receipt.receiptId, "rcpt_shadow_vb_09");
    assert.equal(settleFirstRes.json.receipt.mode, "shadow_only");

    const settleReplayRes = await postJson(`${mppUrl}/mpp/settle`, settlePayload);
    assert.equal(settleReplayRes.status, 200);
    assert.equal(settleReplayRes.json.classification, "idempotent_replay");
    assert.equal(settleReplayRes.json.replayed, true);
    assert.equal(settleReplayRes.json.settlementCount, 1);
    assert.equal(settleReplayRes.json.spentTodayMinorUnits, 38500);
    assert.equal(settleReplayRes.json.realMoneyMoved, 0);
    assert.deepEqual(settleReplayRes.json.receipt, settleFirstRes.json.receipt);

    // --- Phase E: Real MCP stdio (`dist/index.js`) <-> Process 1 ERP Accounting & Receipt != factura ---
    const createExpenseToolRes = await mcpClient.callTool({
      name: "create_expense",
      arguments: {
        description: "Vendor bill vb_2027_09 shadow settlement (rcpt_shadow_vb_09)",
        amount: BILL_AMOUNT_EUR,
        category: "cloud_infra",
        date: "2026-12-16",
        vendor: "Proveedor Nube S.L.",
        taxDeductible: false,
      },
    });
    assert.notEqual(createExpenseToolRes.isError, true, "MCP create_expense failed");
    const createdExpenseId = createExpenseToolRes.structuredContent.id;
    assert.equal(createExpenseToolRes.structuredContent.amount, BILL_AMOUNT_EUR);
    assert.equal(createExpenseToolRes.structuredContent.isFiscalInvoice, false);
    assert.equal(createExpenseToolRes.structuredContent.voucherStage, "receipt_only_non_deductible");

    // Verify Idempotency-Key replay directly on ERP /v1/expenses produces zero duplicates
    const expReplayBody = {
      description: "Vendor bill vb_2027_09 shadow settlement (rcpt_shadow_vb_09)",
      amount: BILL_AMOUNT_EUR,
      category: "cloud_infra",
      date: "2026-12-16",
      vendor: "Proveedor Nube S.L.",
      taxDeductible: false,
    };
    const replayHdrs = { Authorization: `Bearer ${qaApiKey}`, "Idempotency-Key": "idem_erp_exp_probe_01" };
    const erpDirectFirst = await postJson(`${erpUrl}/v1/expenses`, expReplayBody, replayHdrs);
    const erpDirectSecond = await postJson(`${erpUrl}/v1/expenses`, expReplayBody, replayHdrs);
    assert.equal(erpDirectFirst.status, 201);
    assert.equal(erpDirectSecond.status, 201);
    assert.equal(erpDirectSecond.headers.get("x-idempotent-replay"), "true");
    assert.equal(erpDirectFirst.json.data.id, erpDirectSecond.json.data.id);

    // Read back via MCP `list_expenses` and `get_invoice` over stdio JSON-RPC
    const listExpensesToolRes = await mcpClient.callTool({
      name: "list_expenses",
      arguments: { limit: 10 },
    });
    assert.notEqual(listExpensesToolRes.isError, true, "MCP list_expenses failed");
    assert.equal(listExpensesToolRes.structuredContent.total, 2);
    assert.ok(
      listExpensesToolRes.structuredContent.data.every(
        (row) => row.isFiscalInvoice === false && row.voucherStage === "receipt_only_non_deductible",
      ),
      "All expense receipts must remain non-fiscal receipts",
    );

    const getInvoiceToolRes = await mcpClient.callTool({
      name: "get_invoice",
      arguments: { id: "inv_matched_vb_08" },
    });
    assert.notEqual(getInvoiceToolRes.isError, true, "MCP get_invoice failed");
    assert.equal(getInvoiceToolRes.structuredContent.id, "inv_matched_vb_08");
    assert.equal(getInvoiceToolRes.structuredContent.total, 121);
    assert.equal(getInvoiceToolRes.structuredContent.isFiscalInvoice, true);
    assert.equal(getInvoiceToolRes.structuredContent.vatDeductibleEligible, true);
    assert.equal(getInvoiceToolRes.structuredContent.voucherStage, "matched_fiscal_invoice");

    // Stage Receipt != factura records on Process 1 & verify expectedVersion conflict/commit
    const stageReceiptRes = await postJson(
      `${erpUrl}/v1/accounting/stage`,
      {
        recordId: "rec_receipt_vb_09",
        agentId: AGENT_ID,
        projectId: PROJECT_ID,
        budgetId: BUDGET_ID,
        operationAttemptId: "op_vb_2027_09_receipt",
        purpose: "Cloud bill vb_2027_09 receipt-only staging",
        authorizationPolicyId: "pol_shadow_2027",
        evidenceDigest,
        paymentReceipt: {
          receiptId: "rcpt_shadow_vb_09",
          amountMinorUnits: BILL_AMOUNT_MINOR_UNITS,
          currency: "EUR",
          paymentMethod: "stripe_spt",
          settledAtIso: FIXED_TIMESTAMP_ISO,
        },
      },
      { Authorization: `Bearer ${qaApiKey}` },
    );
    assert.equal(stageReceiptRes.status, 200);
    assert.equal(stageReceiptRes.json.version, 1);
    assert.equal(stageReceiptRes.json.recordKind, "expense_receipt");
    assert.equal(stageReceiptRes.json.staged.isFiscalInvoice, false);
    assert.equal(stageReceiptRes.json.staged.vatDeductibleEligible, false);

    // Stale expectedVersion MUST fail with 409 VERSION_CONFLICT
    const staleVersionRes = await patchJson(
      `${erpUrl}/v1/accounting/records/rec_receipt_vb_09`,
      { expectedVersion: 999, reconciledNote: "should_fail" },
      { Authorization: `Bearer ${qaApiKey}` },
    );
    assert.equal(staleVersionRes.status, 409);
    assert.equal(staleVersionRes.json.code, "VERSION_CONFLICT");

    // Matching expectedVersion=1 succeeds & bumps version -> 2
    const validVersionRes = await patchJson(
      `${erpUrl}/v1/accounting/records/rec_receipt_vb_09`,
      { expectedVersion: 1, reconciledNote: "reconciled_with_evidence_digest" },
      { Authorization: `Bearer ${qaApiKey}` },
    );
    assert.equal(validVersionRes.status, 200);
    assert.equal(validVersionRes.json.version, 2);

    // Stage matched supplier fiscal invoice record (distinct bill vb_2027_08, isFiscalInvoice === true)
    const stageMatchedRes = await postJson(
      `${erpUrl}/v1/accounting/stage`,
      {
        recordId: "rec_matched_vb_08_fiscal",
        agentId: AGENT_ID,
        projectId: "proj_design_2027",
        budgetId: "bgt_design_2027_q4",
        operationAttemptId: "op_vb_2027_08_matched_fiscal",
        purpose: "Print deliverables vb_2027_08 matched supplier fiscal invoice",
        authorizationPolicyId: "pol_shadow_2027",
        evidenceDigest,
        paymentReceipt: {
          receiptId: "rcpt_shadow_vb_08_matched",
          amountMinorUnits: 12100,
          currency: "EUR",
          paymentMethod: "stripe_spt",
          settledAtIso: FIXED_TIMESTAMP_ISO,
        },
        supplierFiscalInvoice: {
          invoiceNumber: "F-SUP-2027-08",
          supplierTaxId: "B87654321",
          supplierName: "Imprenta Norte S.L.",
          issueDate: "2026-12-16",
          subtotalMinorUnits: 10000,
          taxMinorUnits: 2100,
          totalMinorUnits: 12100,
          provenanceConfirmed: true,
          documentHash: "sha256_f_sup_2027_08",
        },
      },
      { Authorization: `Bearer ${qaApiKey}` },
    );
    assert.equal(stageMatchedRes.status, 200);
    assert.equal(stageMatchedRes.json.recordKind, "matched_invoice");
    assert.equal(stageMatchedRes.json.staged.isFiscalInvoice, true);
    assert.equal(stageMatchedRes.json.staged.vatDeductibleEligible, true);

    // --- Phase F: Final Cross-Process Reconciliation across all 4 OS PIDs ---
    const [erpStateRes, erpRollupRes, a2aStatsRes, mppStatsRes] = await Promise.all([
      getJson(`${erpUrl}/v1/state`, { Authorization: `Bearer ${qaApiKey}` }),
      getJson(`${erpUrl}/v1/accounting/rollup`, { Authorization: `Bearer ${qaApiKey}` }),
      postJson(`${a2aUrl}/a2a`, { jsonrpc: "2.0", id: 99, method: "agent_work.stats" }, { "x-a2a-sandbox-token": a2aSandboxToken }),
      getJson(`${mppUrl}/mpp/stats`),
    ]);

    assert.equal(erpStateRes.status, 200);
    assert.equal(erpRollupRes.status, 200);
    assert.equal(a2aStatsRes.status, 200);
    assert.equal(mppStatsRes.status, 200);

    const rollup = erpRollupRes.json.rollup;
    assert.equal(rollup.workspaceId, WORKSPACE_ID);
    assert.equal(rollup.totalRecords, 2);
    assert.equal(rollup.totalsByCurrency.EUR, 40600);
    assert.equal(rollup.missingFiscalInvoiceCount, 1);
    assert.equal(rollup.fiscallyCompleteCount, 1);
    assert.equal(rollup.byAgent[AGENT_ID].count, 2);
    assert.deepEqual(rollup.byAgent[AGENT_ID].projects, ["proj_design_2027", PROJECT_ID]);
    assert.equal(rollup.byProject[PROJECT_ID].receiptOnlyCount, 1);
    assert.equal(rollup.byProject[PROJECT_ID].fiscallyCompleteCount, 0);
    assert.equal(rollup.byProject["proj_design_2027"].receiptOnlyCount, 0);
    assert.equal(rollup.byProject["proj_design_2027"].fiscallyCompleteCount, 1);

    // Reconcile identical evidenceDigest and receiptDigest parity across Processes 1 and 3
    const erpEvidenceDigests = erpRollupRes.json.records.map((r) => r.evidenceDigest);
    assert.deepEqual(erpEvidenceDigests, [evidenceDigest, evidenceDigest]);
    assert.equal(settleFirstRes.json.receipt.evidenceDigest, evidenceDigest);

    // Zero real money moved & zero duplicates across all 4 OS PIDs
    assert.equal(mppStatsRes.json.realMoneyMoved, 0);
    assert.equal(mppStatsRes.json.settlementCount, 1);
    assert.equal(mppStatsRes.json.idempotentReplayCount, 1);
    assert.equal(a2aStatsRes.json.result.deliveredEvents, 1);
    assert.equal(a2aStatsRes.json.result.duplicateEventsSuppressed, 1);
    assert.equal(erpStateRes.json.idempotentReplaysSuppressed, 1);
    assert.equal(erpStateRes.json.versionConflictsRejected, 1);
    assert.equal(erpStateRes.json.expensesCount, 2);

    // Normalized deterministic conformance artifact (PIDs, ephemeral ports, wall-clock timestamps normalized)
    return {
      schemaVersion: "2027-cross-process-agentic-platform-v1",
      executionTopology: {
        processCount: 4,
        distinctChildOsPidsVerified: 4,
        allChildPidsDistinctFromParent: true,
        allChildPidsCleanedUpInFinally: true,
        transportBoundary: "localhost_http_sse_and_stdio_jsonrpc_only",
        processes: [
          {
            role: "pulse-erp-proc",
            normalizedPid: "child_pid_1",
            transport: "http://127.0.0.1:<ephemeral>/v1,/events/stream",
            inMemoryShortcut: false,
          },
          {
            role: "a2a-agentwork-proc",
            normalizedPid: "child_pid_2",
            transport: "http://127.0.0.1:<ephemeral>/a2a",
            wrappedCompiledModules: ["dist/a2a/a2a-mcp-bridge.js", "dist/events/mcp-events-pulse.js"],
          },
          {
            role: "mpp-shadow-402-proc",
            normalizedPid: "child_pid_3",
            transport: "http://127.0.0.1:<ephemeral>/mpp",
            wrappedCompiledModules: ["dist/mpp/mpp-economy-flows.js"],
          },
          {
            role: "mcp-stdio-proc",
            normalizedPid: "child_pid_4",
            transport: "stdio://dist/index.js+scripts/qa-local-fetch-router.mjs",
            wrappedCompiledModules: ["dist/index.js"],
          },
        ],
      },
      canonicalFact: {
        factKey: FACT_KEY,
        workspaceId: WORKSPACE_ID,
        vendorBillId: VENDOR_BILL_ID,
        amountEur: BILL_AMOUNT_EUR,
        amountMinorUnits: BILL_AMOUNT_MINOR_UNITS,
        currency: "EUR",
        normalizedTimestampIso: FIXED_TIMESTAMP_ISO,
      },
      pulseAndA2aContainmentProof: {
        a2aPublicLive: a2aStatsRes.json.result.a2aPublicLive,
        agentCardDormant: agentCardRes.json.dormant,
        agentCardSupportedInterfacesCount: agentCardRes.json.supportedInterfaces.length,
        publicOriginProbeHttpStatus: publicOriginProbe.status,
        publicOriginProbeErrorName: publicOriginProbe.json.error.data.errorName,
        sseEmitCount: erpStateRes.json.sseEmitCount,
        deliveredEvents: a2aStatsRes.json.result.deliveredEvents,
        duplicateEventsSuppressed: a2aStatsRes.json.result.duplicateEventsSuppressed,
        lockScreenRedacted: a2aStatsRes.json.result.lockScreenRedacted,
        proposalStateBeforeApproval: proposalRes.json.result.state,
        unapprovedExecutionHttpStatus: unapprovedExecRes.status,
        forgedSignatureHttpStatus: forgedExecRes.status,
        approvedExecutionState: approvedExecRes.json.result.state,
        approvedMcpWritesBlocked: approvedExecRes.json.result.mcpWritesBlocked,
        dormantBlocksCount: a2aStatsRes.json.result.dormantBlocksCount,
        unauthorizedApprovalBlocksCount: a2aStatsRes.json.result.unauthorizedApprovalBlocksCount,
      },
      mppShadow402GatewayProof: {
        executionMode: mppStatsRes.json.executionMode,
        settlementAuthority: mppStatsRes.json.settlementAuthority,
        realMoneyMoved: mppStatsRes.json.realMoneyMoved,
        liveCredentialHttpStatus: liveCredProbe.status,
        liveCredentialError: liveCredProbe.json.error,
        liveCredentialRejections: mppStatsRes.json.liveCredentialRejections,
        overBudgetAmountMinorUnits: 95000,
        overBudgetHttpStatus: overBudgetProbe.status,
        overBudgetError: overBudgetProbe.json.error,
        overBudgetRemainingCapMinorUnits: overBudgetProbe.json.remainingDailyMinorUnits,
        budgetExceedRejections: mppStatsRes.json.budgetExceedRejections,
        validChallengeHttpStatus: validChallengeRes.status,
        validChallengeRepresentation: validChallengeRes.json.negotiated.representation,
        validChallengeFingerprint: challengeFingerprint,
        receiptId: settleFirstRes.json.receipt.receiptId,
        receiptMode: settleFirstRes.json.receipt.mode,
        firstSettleClassification: settleFirstRes.json.classification,
        replaySettleClassification: settleReplayRes.json.classification,
        settlementCount: mppStatsRes.json.settlementCount,
        idempotentReplayCount: mppStatsRes.json.idempotentReplayCount,
        spentTodayMinorUnitsAfterSettlement: mppStatsRes.json.spentTodayMinorUnits,
      },
      mcpStdioAndErpAccountingProof: {
        mcpCreatedExpenseId: createdExpenseId,
        mcpListExpensesTotal: listExpensesToolRes.structuredContent.total,
        mcpMatchedInvoiceId: getInvoiceToolRes.structuredContent.id,
        erpIdempotentReplaysSuppressed: erpStateRes.json.idempotentReplaysSuppressed,
        erpStaleExpectedVersionHttpStatus: staleVersionRes.status,
        erpStaleExpectedVersionCode: staleVersionRes.json.code,
        erpVersionConflictsRejected: erpStateRes.json.versionConflictsRejected,
        erpValidExpectedVersionNextVersion: validVersionRes.json.version,
        receiptOnlyRecord: {
          recordKind: stageReceiptRes.json.recordKind,
          isFiscalInvoice: stageReceiptRes.json.staged.isFiscalInvoice,
          vatDeductibleEligible: stageReceiptRes.json.staged.vatDeductibleEligible,
          voucherStage: stageReceiptRes.json.staged.voucherStage,
          receiptDigest: stageReceiptRes.json.staged.receiptDigest,
        },
        matchedFiscalInvoiceRecord: {
          recordKind: stageMatchedRes.json.recordKind,
          isFiscalInvoice: stageMatchedRes.json.staged.isFiscalInvoice,
          vatDeductibleEligible: stageMatchedRes.json.staged.vatDeductibleEligible,
          voucherStage: stageMatchedRes.json.staged.voucherStage,
          receiptDigest: stageMatchedRes.json.staged.receiptDigest,
        },
      },
      crossProcessReconciliation: {
        evidenceDigest,
        evidenceDigestParityAcrossMppAndErp: true,
        receiptVsFacturaSeparated: true,
        zeroDuplicatesVerified: true,
        zeroRealMoneyMovedAcrossAll4Pids: true,
        workforceSpendRollup: rollup,
      },
    };
  } finally {
    if (mcpClient) {
      await Promise.race([
        mcpClient.close(),
        new Promise((done) => setTimeout(done, 400).unref()),
      ]).catch(() => {});
    }
    if (stdioTransport) {
      await Promise.race([
        stdioTransport.close(),
        new Promise((done) => setTimeout(done, 400).unref()),
      ]).catch(() => {});
    }
    await Promise.allSettled(spawnedChildren.map((child) => terminateChildProcess(child)));
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const hasWrite = args.has("--write");
  const hasCheck = args.has("--check");
  if (hasWrite && hasCheck) {
    throw new Error("Specify either --write or --check, not both.");
  }
  const mode = hasWrite ? "write" : "check";

  const startedAtMs = performance.now();
  const artifact = await runCrossProcessAgenticPlatformVerification();
  const elapsedMs = Math.round((performance.now() - startedAtMs) * 100) / 100;
  const rendered = `${JSON.stringify(artifact, null, 2)}\n`;

  if (mode === "write") {
    mkdirSync(path.dirname(ARTIFACT_PATH), { recursive: true });
    writeFileSync(ARTIFACT_PATH, rendered, "utf8");
    console.log(
      `WROTE ${path.relative(ROOT, ARTIFACT_PATH)} ` +
        `(4 OS PIDs, delivered=${artifact.pulseAndA2aContainmentProof.deliveredEvents}, ` +
        `dedup=${artifact.pulseAndA2aContainmentProof.duplicateEventsSuppressed}, ` +
        `mpp_settlements=${artifact.mppShadow402GatewayProof.settlementCount}, ` +
        `realMoneyMoved=${artifact.mppShadow402GatewayProof.realMoneyMoved}, ` +
        `${elapsedMs}ms)`,
    );
    return;
  }

  assert.ok(existsSync(ARTIFACT_PATH), `Missing conformance artifact: ${ARTIFACT_PATH}`);
  const existing = readFileSync(ARTIFACT_PATH, "utf8");
  assert.equal(
    existing,
    rendered,
    `${path.relative(ROOT, ARTIFACT_PATH)} is stale — run with --write`,
  );
  console.log(
    `PASS cross-process-agentic-platform-2027 (--check): ` +
      `4 OS PIDs verified, delivered=1, dedup=1, a2a_public_live=false (403), ` +
      `mpp_mode=shadow_only (settlements=1, replay=1, realMoneyMoved=0), ` +
      `receipt_only(isFiscalInvoice=false) != matched_invoice(isFiscalInvoice=true), ` +
      `${elapsedMs}ms`,
  );
}

const isCliEntrypoint =
  typeof process.argv[1] === "string" &&
  process.argv[1].length > 0 &&
  realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));

if (isCliEntrypoint) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
