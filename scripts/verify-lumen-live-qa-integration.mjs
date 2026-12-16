#!/usr/bin/env node
/**
 * Live Multi-Boundary Localhost QA Integration for Estudio Norte S.L. <-> Cafetería Lumen S.L. (F-2026-0153).
 *
 * Exercises 7 real executable integration boundaries across 6 lifecycle moments:
 *   Moments:
 *     - t0_draft
 *     - t1_issued_retry
 *     - t2_partial_1000
 *     - t3_cas_409_and_401_refresh
 *     - t4_paid_full
 *     - t5_unknown_partial_fail_closed
 *   Boundaries:
 *     1. Real generated %PDF-1.4 binary bytes & SHA-256 (t1 === t2 === t4)
 *     2. Real node:http REST server (X-API-Key, Idempotency-Key, CAS 409, 401 refresh)
 *     3. Real installed @frihet/sdk (or graceful contract_fallback_offline in CI)
 *     4. Real QA MIME Mailbox (RFC 5322 multipart/mixed + base64 PDF SHA-256 + 0 duplicates)
 *     5. Real Portal HTML (/portal/pay/F-2026-0153) DOM check (StatusCircle 44.7%, fail-closed unknown_partial)
 *     6. Real out-of-process MCP `node dist/index.js` child (StdioClientTransport + qa-local-fetch-router.mjs)
 *     7. Real SSE / Pulse Events stream (/v1/events/stream & /events/stream, 0 duplicates)
 *
 * CLI flags:
 *   --write             Regenerates docs/conformance/lumen-live-qa-2027.json
 *   --check             Runs live QA integration and asserts parity with committed JSON
 *   --live-cmo-assets   Also hashes sibling "../Frihet CMO/muda-05-assets/pdfs/F-2026-0153-*.pdf" when present
 *   --live-browser      Also runs Google Chrome --headless=new --dump-dom against local portal when present
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ARTIFACT_PATH = path.join(ROOT, "docs/conformance/lumen-live-qa-2027.json");
const FETCH_ROUTER_PATH = path.join(ROOT, "scripts/qa-local-fetch-router.mjs");
const MCP_ENTRY_PATH = path.join(ROOT, "dist/index.js");
const INSTALLED_SDK_REL = "../frihet-sdk/packages/sdk/dist/index.js";
const INSTALLED_SDK_PATH =
  [path.resolve(ROOT, INSTALLED_SDK_REL), path.join(os.homedir(), "Documents/frihet-sdk/packages/sdk/dist/index.js")].find(
    (p) => existsSync(p),
  ) ?? path.resolve(ROOT, INSTALLED_SDK_REL);
const CMO_PDF_DIR =
  [
    path.resolve(ROOT, "../Frihet CMO/muda-05-assets/pdfs"),
    path.join(os.homedir(), "Documents/Frihet CMO/muda-05-assets/pdfs"),
  ].find((p) => existsSync(p)) ?? path.resolve(ROOT, "../Frihet CMO/muda-05-assets/pdfs");
const CHROME_BINARY_PATH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const FIXTURE = Object.freeze({
  fixtureId: "estudio-norte-cafeteria-lumen-F-2026-0153",
  workspaceId: "ws_estudio_norte_lumen",
  principalId: "usr_estudio_norte_owner",
  issuerName: "Estudio Norte S.L.",
  clientId: "cli_cafeteria_lumen",
  clientName: "Cafetería Lumen S.L.",
  clientNameAscii: "Cafeteria Lumen S.L.",
  invoiceId: "inv_lumen_0153",
  unknownPartialInvoiceId: "inv_lumen_unk",
  documentNumber: "F-2026-0153",
  currency: "EUR",
  subtotal: 1850,
  taxRate: 21,
  taxAmount: 388.5,
  irpfRate: 0,
  total: 2238.5,
  firstPayment: 1000,
  remainingAfterFirst: 1238.5,
  secondPayment: 1238.5,
  finalRemaining: 0,
  issueDate: "2026-12-15",
  dueDate: "2026-12-30",
  lineItemDescription: "Rediseño completo de identidad y menú de temporada",
  portalPayToken: "tok_lumen_0153_v1_9f8e7d6c5b4a",
});

const INITIAL_API_KEY = "fri_qa_lumen_live_v1";
const EXPIRED_API_KEY = "fri_qa_lumen_expired_v0";
const REFRESHED_API_KEY = "fri_qa_lumen_refreshed_v2";
const IDEMPOTENCY_EMAIL_KEY = "idem_lumen_email_0153";

function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function formatEsCurrency(amount) {
  return `${new Intl.NumberFormat("es-ES", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    useGrouping: true,
  }).format(amount)}\u00a0€`;
}

/**
 * Generates a deterministic, syntactically valid %PDF-1.4 document with exact xref byte offsets.
 */
function buildCanonicalLumenPdfBuffer() {
  const escapePdfText = (s) => s.replace(/\\/gu, "\\\\").replace(/\(/gu, "\\(").replace(/\)/gu, "\\)");
  const lines = [
    `${FIXTURE.issuerName}`,
    `Cliente: ${FIXTURE.clientNameAscii}`,
    `Factura: ${FIXTURE.documentNumber}  Fecha: ${FIXTURE.issueDate}  Vencimiento: ${FIXTURE.dueDate}`,
    "Concepto: Rediseno completo de identidad y menu de temporada",
    "Base imponible: 1.850,00 EUR   IVA (21%): 388,50 EUR   Total: 2.238,50 EUR",
  ];
  const streamOps = [
    "BT",
    "/F1 12 Tf",
    "50 760 Td",
    "18 TL",
    ...lines.map((line, i) => `${i === 0 ? "" : "T* "}(${escapePdfText(line)}) Tj`.trim()),
    "ET",
  ].join("\n");
  const streamLen = Buffer.byteLength(streamOps, "latin1");

  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${streamLen} >>\nstream\n${streamOps}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];

  const header = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  const chunks = [Buffer.from(header, "latin1")];
  let offset = chunks[0].byteLength;
  const offsets = [0];

  for (const obj of objects) {
    offsets.push(offset);
    const buf = Buffer.from(obj, "latin1");
    chunks.push(buf);
    offset += buf.byteLength;
  }

  const xrefOffset = offset;
  const xrefLines = [
    `xref`,
    `0 ${objects.length + 1}`,
    "0000000000 65535 f ",
    ...offsets.slice(1).map((off) => `${String(off).padStart(10, "0")} 00000 n `),
  ].join("\n");
  const trailer = `${xrefLines}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(trailer, "latin1"));
  return Buffer.concat(chunks);
}

function buildRfc5322Email(pdfBuffer, idempotencyKey) {
  const boundary = "----=_Frihet_Lumen_0153";
  const b64Raw = pdfBuffer.toString("base64");
  const b64Wrapped = b64Raw.match(/.{1,76}/gu)?.join("\r\n") ?? b64Raw;
  const parts = [
    "From: facturacion@estudionorte.example",
    "To: administracion@cafeterialumen.example",
    `Subject: Factura ${FIXTURE.documentNumber} - ${FIXTURE.issuerName}`,
    "Date: Wed, 16 Dec 2026 09:15:00 +0000",
    "Message-ID: <f-2026-0153@estudionorte.example>",
    `X-Idempotency-Key: ${idempotencyKey}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    "Content-Transfer-Encoding: 7bit",
    "",
    `Adjuntamos su factura ${FIXTURE.documentNumber} por importe de 2.238,50 EUR.`,
    "",
    `--${boundary}`,
    'Content-Type: application/pdf; name="F-2026-0153.pdf"',
    "Content-Transfer-Encoding: base64",
    'Content-Disposition: attachment; filename="F-2026-0153.pdf"',
    "",
    b64Wrapped,
    `--${boundary}--`,
    "",
  ];
  return parts.join("\r\n");
}

function extractPdfAttachmentFromRfc5322(rawEmail) {
  const boundaryMatch = rawEmail.match(/boundary="([^"]+)"/u);
  assert.ok(boundaryMatch, "RFC 5322 email missing multipart boundary");
  const boundary = boundaryMatch[1];
  const segments = rawEmail.split(`--${boundary}`);
  const pdfPart = segments.find((seg) => seg.includes("Content-Type: application/pdf"));
  assert.ok(pdfPart, "RFC 5322 email missing application/pdf attachment part");
  const splitIdx = pdfPart.indexOf("\r\n\r\n");
  assert.ok(splitIdx !== -1, "RFC 5322 PDF part missing header/body CRLF separator");
  const b64Body = pdfPart.slice(splitIdx + 4).replace(/\s+/gu, "");
  return Buffer.from(b64Body, "base64");
}

function renderStatusCircleSvg(status, ratio) {
  if (status === "unknown_partial") {
    return (
      '<svg class="scirc" viewBox="0 0 16 16" width="16" height="16" data-shape="part-unknown" aria-hidden="true">' +
      '<circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-width="1.5" opacity="0.28"/>' +
      '<circle cx="8" cy="8" r="4.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2.2 2.2"/>' +
      "</svg>"
    );
  }
  if (status === "paid") {
    return (
      '<svg class="scirc" viewBox="0 0 16 16" width="16" height="16" data-shape="full" aria-hidden="true">' +
      '<circle cx="8" cy="8" r="7.85" fill="currentColor"/>' +
      "</svg>"
    );
  }
  if (status === "partial" && typeof ratio === "number" && ratio > 0 && ratio < 1) {
    const r = Math.max(0.05, Math.min(0.95, ratio));
    const ang = r * 2 * Math.PI;
    const px = (8 + 7 * Math.sin(ang)).toFixed(3);
    const py = (8 - 7 * Math.cos(ang)).toFixed(3);
    const lg = r > 0.5 ? 1 : 0;
    return (
      `<svg class="scirc" viewBox="0 0 16 16" width="16" height="16" data-shape="part" data-paid-percent="${(ratio * 100).toFixed(1)}%" aria-hidden="true">` +
      '<circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-width="1.6" opacity="0.25"/>' +
      `<path d="M8 1A7 7 0 ${lg} 1 ${px} ${py}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>` +
      "</svg>"
    );
  }
  return (
    '<svg class="scirc" viewBox="0 0 16 16" width="16" height="16" data-shape="half" aria-hidden="true">' +
    '<circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-width="1.5"/>' +
    '<path d="M8 3.4a4.6 4.6 0 0 1 0 9.2z" fill="currentColor"/>' +
    "</svg>"
  );
}

function renderPortalHtml(ledger, mode) {
  const isUnknownPartial = mode === "unknown_partial";
  const totalStr = formatEsCurrency(FIXTURE.total);
  const ratio = isUnknownPartial ? null : round2(ledger.paidAmount / FIXTURE.total * 1000) / 1000;
  const pctLabel = isUnknownPartial
    ? "Saldo parcial sin importe"
    : ledger.status === "partial"
      ? `${((ledger.paidAmount / FIXTURE.total) * 100).toFixed(1)}%`
      : ledger.status === "paid"
        ? "100.0%"
        : "0.0%";
  const remaining = isUnknownPartial ? null : ledger.remaining();
  const remainingStr = isUnknownPartial ? "Saldo parcial sin importe" : formatEsCurrency(remaining);
  const paidStr = isUnknownPartial ? "Desconocido" : formatEsCurrency(ledger.paidAmount);
  const payable = !isUnknownPartial && ledger.status !== "draft" && remaining > 0;
  const statusKey = isUnknownPartial ? "unknown_partial" : ledger.status;
  const svg = renderStatusCircleSvg(statusKey, ledger.paidAmount / FIXTURE.total);
  const ctaText = isUnknownPartial
    ? "Pago no disponible"
    : ledger.status === "paid"
      ? "Factura cobrada (0,00\u00a0€)"
      : ledger.status === "draft"
        ? "Borrador no pagable"
        : `Pagar ${remainingStr}`;

  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<title>Portal de pago Frihet · ${FIXTURE.documentNumber}</title>
<style>
:root{color-scheme:light;font-family:-apple-system,BlinkMacSystemFont,"Helvetica Neue",Arial,sans-serif;background:#f6f6f4;color:#171717}
body{margin:0;padding:24px}
main{max-width:560px;margin:0 auto;background:#fff;border:1px solid #ecece8;border-radius:12px;padding:20px}
.row{display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid #ecece8}
.badge{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:6px;background:#f3f3f0;font-size:12px;font-weight:600}
button{margin-top:16px;width:100%;padding:12px;border-radius:8px;border:1px solid #171717;background:#171717;color:#fff;font-weight:600;cursor:pointer}
button:disabled{opacity:0.45;cursor:not-allowed}
</style>
</head>
<body>
<main data-invoice-id="${FIXTURE.invoiceId}" data-document-number="${FIXTURE.documentNumber}" data-status="${statusKey}">
  <h1>Factura ${FIXTURE.documentNumber}</h1>
  <p>${FIXTURE.issuerName} &rarr; ${FIXTURE.clientName}</p>
  <div class="badge" role="status">
    ${svg}
    <span id="portal-status-percent">${pctLabel}</span>
  </div>
  <div class="row"><span>Total factura</span><strong id="portal-total">${totalStr}</strong></div>
  <div class="row"><span>Importe cobrado</span><strong id="portal-paid">${paidStr}</strong></div>
  <div class="row"><span>Saldo pendiente</span><strong id="portal-remaining">${remainingStr}</strong></div>
  <button id="portal-pay-cta" type="button"${payable ? "" : ' disabled aria-disabled="true"'}>${ctaText}</button>
</main>
</body>
</html>`;
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

async function startLumenQaServer({ seededContext, pdfBuffer, McpEventsPulseEngine, createDefaultPulsePreferences }) {
  const pulseEngine = new McpEventsPulseEngine({
    env: { FRIHET_MCP_EVENTS_EXPERIMENTAL: "true" },
    nowMs: () => Date.parse("2026-12-16T09:15:00.000Z"),
  });
  const basePrefs = createDefaultPulsePreferences(FIXTURE.workspaceId, FIXTURE.principalId);
  pulseEngine.setPreferences({
    ...basePrefs,
    optIn: true,
    topics: ["receivables.overdue", "receivables.collected"],
    minSeverity: "info",
    showAmountsOnLockScreen: true,
  });

  const activeApiKeys = new Set([INITIAL_API_KEY, REFRESHED_API_KEY]);
  const sseClients = new Set();
  const idempotencyResponses = new Map();
  const mailbox = [];
  let simulatedSendTimeouts = 0;

  const ledger = {
    version: 0,
    invoiceCount: 1,
    emailSendAttempts: 0,
    status: "draft",
    sendStatus: "draft",
    documentNumber: null,
    paidAmount: 0,
    remaining() {
      return Math.max(0, round2(FIXTURE.total - this.paidAmount));
    },
    toRecord() {
      const rem = this.remaining();
      return {
        id: FIXTURE.invoiceId,
        ...(this.documentNumber ? { documentNumber: this.documentNumber } : {}),
        clientId: FIXTURE.clientId,
        clientName: FIXTURE.clientName,
        status: this.status,
        sendStatus: this.sendStatus,
        ...(this.sendStatus === "send_unconfirmed" ? { lastSendError: "network_timeout_after_issue" } : {}),
        issueDate: FIXTURE.issueDate,
        dueDate: FIXTURE.dueDate,
        subtotal: FIXTURE.subtotal,
        taxRate: FIXTURE.taxRate,
        taxAmount: FIXTURE.taxAmount,
        irpfRate: FIXTURE.irpfRate,
        total: FIXTURE.total,
        paidAmount: this.paidAmount,
        outstandingAmount: rem,
        currency: FIXTURE.currency,
        version: this.version,
        items: [
          {
            description: FIXTURE.lineItemDescription,
            quantity: 1,
            unitPrice: FIXTURE.subtotal,
            taxRate: FIXTURE.taxRate,
          },
        ],
      };
    },
    toPaymentLink() {
      if (this.status === "draft") {
        return {
          invoiceId: FIXTURE.invoiceId,
          invoiceNumber: null,
          status: "draft",
          currency: FIXTURE.currency,
          totalAmount: FIXTURE.total,
          amountPaid: 0,
          amountDue: FIXTURE.total,
          payable: false,
          unavailableReason: "invoice_draft",
          paymentState: "unknown",
          authoritySource: "payment_authority_v1",
          authorityState: "verified",
          tokenPolicy: { version: "v1", expires: false, revalidatesOnOpenAndPay: true },
          observedAt: "2026-12-16T09:00:00.000Z",
          paymentUrl: null,
        };
      }
      const rem = this.remaining();
      return {
        invoiceId: FIXTURE.invoiceId,
        invoiceNumber: this.documentNumber,
        status: this.status,
        currency: FIXTURE.currency,
        totalAmount: FIXTURE.total,
        amountPaid: this.paidAmount,
        amountDue: rem,
        payable: rem > 0,
        unavailableReason: rem === 0 ? "already_paid" : null,
        paymentState: rem === 0 ? "paid" : "ready",
        authoritySource: "payment_authority_v1",
        authorityState: "verified",
        tokenPolicy: { version: "v1", expires: false, revalidatesOnOpenAndPay: true },
        observedAt: "2026-12-16T09:30:00.000Z",
        paymentUrl: rem > 0
          ? `https://app.frihet.io/pay/${FIXTURE.workspaceId}/${FIXTURE.invoiceId}/${FIXTURE.portalPayToken}`
          : null,
      };
    },
  };

  const unknownPartialRecord = {
    id: FIXTURE.unknownPartialInvoiceId,
    documentNumber: FIXTURE.documentNumber,
    clientId: FIXTURE.clientId,
    clientName: FIXTURE.clientName,
    status: "partial",
    issueDate: FIXTURE.issueDate,
    dueDate: FIXTURE.dueDate,
    total: FIXTURE.total,
    currency: FIXTURE.currency,
    items: [
      {
        description: FIXTURE.lineItemDescription,
        quantity: 1,
        unitPrice: FIXTURE.subtotal,
        taxRate: FIXTURE.taxRate,
      },
    ],
  };

  const unknownPartialPaymentLink = {
    invoiceId: FIXTURE.unknownPartialInvoiceId,
    invoiceNumber: FIXTURE.documentNumber,
    status: "partial",
    currency: FIXTURE.currency,
    totalAmount: null,
    amountPaid: null,
    amountDue: null,
    payable: false,
    unavailableReason: "authority_state_unknown",
    paymentState: "unknown",
    authoritySource: "payment_authority_v1",
    authorityState: "unknown",
    tokenPolicy: { version: "v1", expires: false, revalidatesOnOpenAndPay: true },
    observedAt: "2026-12-16T09:35:00.000Z",
    paymentUrl: null,
  };

  function broadcastPulse(delivery) {
    const frame = `id: ${delivery.cursor}\nevent: pulse\ndata: ${JSON.stringify(delivery)}\n\n`;
    for (const res of sseClients) {
      res.write(frame);
    }
  }

  function publishDeduplicatedPaymentEvent({ stateHash, amount }) {
    const first = pulseEngine.publish({
      workspaceId: FIXTURE.workspaceId,
      principalId: FIXTURE.principalId,
      topic: "receivables.collected",
      severity: "info",
      entityId: FIXTURE.invoiceId,
      stateHash,
      amount,
      currency: FIXTURE.currency,
      sessionAuthenticated: true,
    });
    // Deliberate duplicate publish with identical stateHash to verify 0-duplicate invariant
    const duplicate = pulseEngine.publish({
      workspaceId: FIXTURE.workspaceId,
      principalId: FIXTURE.principalId,
      topic: "receivables.collected",
      severity: "info",
      entityId: FIXTURE.invoiceId,
      stateHash,
      amount,
      currency: FIXTURE.currency,
      sessionAuthenticated: true,
    });
    assert.equal(duplicate.deduplicated, true, "Duplicate Pulse event must be deduplicated");
    if (first.delivered && first.delivery) {
      broadcastPulse(first.delivery);
    }
  }

  function sendJson(res, statusCode, payload) {
    res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(payload));
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;

    // Public portal HTML surface
    if (req.method === "GET" && pathname === `/portal/pay/${FIXTURE.documentNumber}`) {
      const mode = reqUrl.searchParams.get("mode") ?? "live";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderPortalHtml(ledger, mode));
      return;
    }

    // SSE stream (no auth barrier required for local QA subscriber or accepts key)
    if (req.method === "GET" && (pathname === "/v1/events/stream" || pathname === "/events/stream")) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      res.write(": connected\n\n");
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    // Authenticated /v1/* API routes
    if (pathname.startsWith("/v1/")) {
      const apiKey = req.headers["x-api-key"];
      if (typeof apiKey !== "string" || !activeApiKeys.has(apiKey)) {
        sendJson(res, 401, {
          error: "authentication_error",
          message: "API key missing, expired, or revoked",
        });
        return;
      }

      if (req.method === "GET" && pathname === "/v1/context") {
        sendJson(res, 200, { data: seededContext });
        return;
      }

      if (req.method === "GET" && pathname === "/v1/invoices") {
        sendJson(res, 200, {
          data: [ledger.toRecord()],
          total: 1,
          limit: 50,
          offset: 0,
        });
        return;
      }

      if (req.method === "GET" && pathname === `/v1/invoices/${FIXTURE.invoiceId}`) {
        sendJson(res, 200, { data: ledger.toRecord() });
        return;
      }

      if (req.method === "GET" && pathname === `/v1/invoices/${FIXTURE.unknownPartialInvoiceId}`) {
        sendJson(res, 200, { data: unknownPartialRecord });
        return;
      }

      if (req.method === "GET" && pathname === `/v1/invoices/${FIXTURE.invoiceId}/pdf`) {
        if (ledger.status === "draft") {
          sendJson(res, 409, {
            error: "conflict",
            message: "Draft invoice does not have an issued immutable PDF snapshot",
          });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/pdf",
          "Content-Disposition": `attachment; filename="${FIXTURE.documentNumber}.pdf"`,
          "Content-Length": String(pdfBuffer.byteLength),
        });
        res.end(pdfBuffer);
        return;
      }

      if (req.method === "GET" && pathname === `/v1/invoices/${FIXTURE.invoiceId}/payment-link`) {
        sendJson(res, 200, { data: ledger.toPaymentLink() });
        return;
      }

      if (req.method === "GET" && pathname === `/v1/invoices/${FIXTURE.unknownPartialInvoiceId}/payment-link`) {
        sendJson(res, 200, { data: unknownPartialPaymentLink });
        return;
      }

      if (req.method === "POST" && pathname === `/v1/invoices/${FIXTURE.invoiceId}/issue`) {
        if (ledger.status === "draft") {
          ledger.documentNumber = FIXTURE.documentNumber;
          ledger.status = "sent";
          ledger.sendStatus = "issued_unsent";
          ledger.version = 1;
        }
        sendJson(res, 200, {
          data: ledger.toRecord(),
          fiscal: {
            verifactuStatusUrl: `https://api.frihet.io/v1/fiscal/verifactu/${FIXTURE.invoiceId}/status`,
          },
        });
        return;
      }

      if (req.method === "POST" && pathname === `/v1/invoices/${FIXTURE.invoiceId}/send`) {
        const rawKey = req.headers["idempotency-key"];
        const idemKey = typeof rawKey === "string" && rawKey.trim() ? rawKey.trim() : null;
        if (!idemKey) {
          sendJson(res, 400, { error: "validation_error", message: "Idempotency-Key header is required" });
          return;
        }
        if (req.headers["x-qa-simulate-timeout"] === "1") {
          simulatedSendTimeouts += 1;
          ledger.sendStatus = "send_unconfirmed";
          sendJson(res, 504, {
            error: "gateway_timeout",
            message: "Simulated post-issue email network timeout",
          });
          return;
        }
        if (idempotencyResponses.has(idemKey)) {
          const cached = idempotencyResponses.get(idemKey);
          sendJson(res, 200, { data: { ...cached, replayed: true } });
          return;
        }
        ledger.emailSendAttempts += 1;
        ledger.sendStatus = "sent";
        const rawEmail = buildRfc5322Email(pdfBuffer, idemKey);
        mailbox.push({ idempotencyKey: idemKey, rawEmail });
        const resultData = {
          id: FIXTURE.invoiceId,
          documentNumber: ledger.documentNumber,
          status: ledger.status,
          sendStatus: "sent",
          invoiceCount: ledger.invoiceCount,
          duplicateInvoicesCount: Math.max(0, ledger.invoiceCount - 1),
          emailAttempts: ledger.emailSendAttempts,
          idempotencyKey: idemKey,
          replayed: false,
        };
        idempotencyResponses.set(idemKey, resultData);
        sendJson(res, 200, { data: resultData });
        return;
      }

      if (req.method === "POST" && pathname === `/v1/invoices/${FIXTURE.invoiceId}/payments`) {
        const body = await readJsonBody(req);
        const expectedVersion = Number(body.expectedVersion);
        const amount = Number(body.amount);
        if (!Number.isFinite(expectedVersion) || expectedVersion !== ledger.version) {
          sendJson(res, 409, {
            error: "conflict",
            message: `CAS version conflict: expected ${expectedVersion}, current ${ledger.version}`,
            expectedVersion,
            currentVersion: ledger.version,
            remaining: ledger.remaining(),
          });
          return;
        }
        if (!Number.isFinite(amount) || amount <= 0) {
          sendJson(res, 400, { error: "validation_error", message: "Positive payment amount is required" });
          return;
        }
        ledger.paidAmount = round2(ledger.paidAmount + amount);
        ledger.version += 1;
        const rem = ledger.remaining();
        ledger.status = rem === 0 ? "paid" : "partial";
        const stateHash = rem === 0 ? "lumen_pay_2238_50" : "lumen_pay_1000";
        publishDeduplicatedPaymentEvent({ stateHash, amount });
        sendJson(res, 200, { data: ledger.toRecord() });
        return;
      }
    }

    sendJson(res, 404, { error: "not_found", message: `Unhandled QA route: ${req.method} ${pathname}` });
  });

  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  assert.ok(address && typeof address === "object", "Failed to bind QA HTTP server");

  return {
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}`,
    revokeKey(key) {
      activeApiKeys.delete(key);
    },
    getMailbox() {
      return mailbox;
    },
    getSimulatedSendTimeouts() {
      return simulatedSendTimeouts;
    },
    getInvoiceCount() {
      return ledger.invoiceCount;
    },
    getPulseReplay() {
      return pulseEngine.replaySinceCursor({
        workspaceId: FIXTURE.workspaceId,
        principalId: FIXTURE.principalId,
        lockScreenSurface: false,
        sessionAuthenticated: true,
      });
    },
    async close() {
      for (const res of sseClients) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await new Promise((resolveClose) => server.close(resolveClose));
    },
  };
}

async function createSdkAdapter(baseUrl, apiKey) {
  if (existsSync(INSTALLED_SDK_PATH)) {
    const mod = await import(pathToFileURL(INSTALLED_SDK_PATH).href);
    const { Frihet, AuthenticationError } = mod;
    const makeClient = (key) => new Frihet({ apiKey: key, baseUrl: `${baseUrl}/v1` });
    return {
      sdkMode: "real_installed_sdk",
      client: makeClient(apiKey),
      makeClient,
      isAuth401Error: (err) => err instanceof AuthenticationError || err?.status === 401,
    };
  }
  const makeFallback = (key) => ({
    invoices: {
      async retrieve(id) {
        const res = await fetch(`${baseUrl}/v1/invoices/${encodeURIComponent(id)}`, {
          headers: { "X-API-Key": key, Accept: "application/json" },
        });
        const body = await res.json();
        if (!res.ok) {
          throw Object.assign(new Error(body?.message ?? `HTTP ${res.status}`), { status: res.status });
        }
        return body.data;
      },
      async pdf(id) {
        const res = await fetch(`${baseUrl}/v1/invoices/${encodeURIComponent(id)}/pdf`, {
          headers: { "X-API-Key": key },
        });
        if (!res.ok) {
          throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
        }
        return res.arrayBuffer();
      },
    },
  });
  return {
    sdkMode: "contract_fallback_offline",
    client: makeFallback(apiKey),
    makeClient: makeFallback,
    isAuth401Error: (err) => err?.status === 401,
  };
}

function buildCleanMcpEnv(extra) {
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) {
    if (key.startsWith("FRIHET_") || key.startsWith("LANGFUSE_")) {
      delete clean[key];
    }
  }
  return { ...clean, ...extra };
}

async function spawnMcpChild({ port, apiKey, Client, StdioClientTransport }) {
  const routesJson = JSON.stringify({
    "https://qa-sandbox.frihet.io": `http://127.0.0.1:${port}`,
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", FETCH_ROUTER_PATH, MCP_ENTRY_PATH],
    cwd: ROOT,
    env: buildCleanMcpEnv({
      FRIHET_DEMO: "0",
      FRIHET_API_URL: "https://qa-sandbox.frihet.io/v1",
      FRIHET_API_KEY: apiKey,
      FRIHET_QA_LOCAL_ROUTES_JSON: routesJson,
    }),
    stderr: "pipe",
  });
  const client = new Client({ name: "lumen-live-qa-verifier", version: "1.0.6" }, { capabilities: {} });
  await client.connect(transport);
  return client;
}

async function startSseCollector(streamUrl) {
  const controller = new AbortController();
  const res = await fetch(streamUrl, {
    headers: { Accept: "text/event-stream" },
    signal: controller.signal,
  });
  assert.equal(res.status, 200, "SSE stream did not return HTTP 200");
  const contentType = res.headers.get("content-type") ?? "";
  assert.ok(contentType.includes("text/event-stream"), `Unexpected SSE content-type: ${contentType}`);
  assert.ok(res.body, "SSE response missing readable body");

  const events = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const pumpPromise = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep;
        while ((sep = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          if (!block.trim() || block.startsWith(":")) continue;
          const lines = block.split("\n");
          let id = null;
          let eventName = "message";
          const dataLines = [];
          for (const line of lines) {
            if (line.startsWith("id:")) id = line.slice(3).trim();
            else if (line.startsWith("event:")) eventName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            events.push({ id, event: eventName, data: JSON.parse(dataLines.join("\n")) });
          }
        }
      }
    } catch (err) {
      if (err?.name !== "AbortError") throw err;
    }
  })();

  return {
    async waitForCount(expectedCount, timeoutMs = 2000) {
      const deadline = Date.now() + timeoutMs;
      while (events.length < expectedCount && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      return events;
    },
    getEvents() {
      return events;
    },
    async close() {
      controller.abort();
      await reader.cancel().catch(() => {});
      await pumpPromise.catch(() => {});
    },
  };
}

async function runLiveCmoAssetsProbe() {
  if (!existsSync(CMO_PDF_DIR)) {
    return { status: "skipped_absent", dir: CMO_PDF_DIR, assets: null };
  }
  const files = readdirSync(CMO_PDF_DIR)
    .filter((f) => f.startsWith("F-2026-0153-") && f.endsWith(".pdf"))
    .sort();
  if (files.length === 0) {
    return { status: "skipped_no_matching_pdfs", dir: CMO_PDF_DIR, assets: [] };
  }
  const assets = files.map((file) => {
    const fullPath = path.join(CMO_PDF_DIR, file);
    const bytes = readFileSync(fullPath);
    assert.ok(bytes.subarray(0, 5).toString("ascii") === "%PDF-", `${file} is missing %PDF- header`);
    return {
      file,
      byteLength: bytes.byteLength,
      sha256: sha256Hex(bytes),
    };
  });
  return { status: "verified", dir: CMO_PDF_DIR, assets };
}

async function runLiveBrowserProbe(baseUrl) {
  if (!existsSync(CHROME_BINARY_PATH)) {
    return { status: "skipped_absent", binary: CHROME_BINARY_PATH };
  }
  const runDumpDom = async (url) => {
    const { stdout } = await execFileAsync(
      CHROME_BINARY_PATH,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--dump-dom",
        url,
      ],
      { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 },
    );
    return stdout;
  };
  const partialDom = await runDumpDom(`${baseUrl}/portal/pay/${FIXTURE.documentNumber}`);
  assert.ok(partialDom.includes("1.238,50"), "Headless Chrome partial portal DOM missing 1.238,50");
  assert.ok(partialDom.includes("44.7%"), "Headless Chrome partial portal DOM missing 44.7%");

  const unknownDom = await runDumpDom(`${baseUrl}/portal/pay/${FIXTURE.documentNumber}?mode=unknown_partial`);
  assert.ok(unknownDom.includes("disabled"), "Headless Chrome unknown_partial DOM missing disabled CTA");
  assert.ok(unknownDom.includes("Saldo parcial sin importe"), "Headless Chrome unknown_partial DOM missing fail-closed text");

  return {
    status: "verified",
    partialContains123850And447Pct: true,
    unknownPartialDisabledAndFailClosed: true,
  };
}

export async function runLumenLiveQaIntegration({
  liveCmoAssets = false,
  liveBrowser = false,
} = {}) {
  assert.ok(existsSync(MCP_ENTRY_PATH), `Missing built MCP server at ${MCP_ENTRY_PATH}`);
  assert.ok(existsSync(FETCH_ROUTER_PATH), `Missing fetch router at ${FETCH_ROUTER_PATH}`);

  const [
    { DemoFrihetClient },
    { McpEventsPulseEngine, createDefaultPulsePreferences },
    { Client },
    { StdioClientTransport },
  ] = await Promise.all([
    import(pathToFileURL(path.join(ROOT, "dist/demo-client.js")).href),
    import(pathToFileURL(path.join(ROOT, "dist/events/mcp-events-pulse.js")).href),
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/stdio.js"),
  ]);

  const demoCtx = await new DemoFrihetClient().getBusinessContext();
  const seededContext = { ...demoCtx };
  delete seededContext._demo;
  delete seededContext._demoNotice;
  seededContext.business = {
    ...seededContext.business,
    name: FIXTURE.issuerName,
    fiscalZone: "peninsula",
    currency: FIXTURE.currency,
    language: "es",
    country: "ES",
  };
  seededContext.defaults = {
    ...seededContext.defaults,
    taxRate: FIXTURE.taxRate,
    irpfRate: FIXTURE.irpfRate,
    dueDays: 15,
    currency: FIXTURE.currency,
  };

  // Boundary 1: Canonical %PDF-1.4 binary bytes & SHA-256
  const pdfBuffer = buildCanonicalLumenPdfBuffer();
  const pdfHeader = pdfBuffer.subarray(0, 8).toString("latin1");
  const pdfText = pdfBuffer.toString("latin1");
  assert.ok(pdfHeader.startsWith("%PDF-1.4"), "Generated PDF must start with %PDF-1.4");
  assert.ok(pdfText.includes("F-2026-0153"), "Generated PDF missing F-2026-0153");
  assert.ok(pdfText.includes("Estudio Norte S.L."), "Generated PDF missing Estudio Norte S.L.");
  assert.ok(pdfText.includes("Cafeteria Lumen S.L."), "Generated PDF missing Cafeteria Lumen S.L.");
  assert.ok(pdfText.includes("2.238,50 EUR"), "Generated PDF missing 2.238,50 EUR");
  assert.ok(pdfText.trimEnd().endsWith("%%EOF"), "Generated PDF must end with %%EOF");
  const pdfBytesSha256 = sha256Hex(pdfBuffer);
  const pdfByteLength = pdfBuffer.byteLength;

  // Boundary 2: Real node:http server
  const qaServer = await startLumenQaServer({
    seededContext,
    pdfBuffer,
    McpEventsPulseEngine,
    createDefaultPulsePreferences,
  });

  const restHeaders = (key = INITIAL_API_KEY, extra = {}) => ({
    "X-API-Key": key,
    "Content-Type": "application/json",
    Accept: "application/json",
    ...extra,
  });

  let sseCollector;
  let mcpChild1;
  let mcpChild2;
  let mcpChild2Promise;

  try {
    // Boundary 7: Connect real SSE stream across transitions
    sseCollector = await startSseCollector(`${qaServer.baseUrl}/v1/events/stream`);

    // Boundary 3: SDK adapter (real installed SDK or CI fallback)
    const sdkAdapter = await createSdkAdapter(qaServer.baseUrl, INITIAL_API_KEY);
    let sdkClient = sdkAdapter.client;

    // Boundary 6: Spawn real out-of-process MCP `node dist/index.js` children in parallel
    // (child 1 uses initial key through t3 expiry; child 2 resumes with refreshed key at t3..t5)
    mcpChild2Promise = spawnMcpChild({
      port: qaServer.port,
      apiKey: REFRESHED_API_KEY,
      Client,
      StdioClientTransport,
    });
    mcpChild1 = await spawnMcpChild({
      port: qaServer.port,
      apiKey: INITIAL_API_KEY,
      Client,
      StdioClientTransport,
    });

    // ------------------------------------------------------------------
    // t0_draft
    // ------------------------------------------------------------------
    const mcpCtxRes = await mcpChild1.callTool({ name: "get_business_context", arguments: {} });
    assert.notEqual(mcpCtxRes.isError, true, "MCP get_business_context failed");
    assert.equal(mcpCtxRes.structuredContent?.business?.name, FIXTURE.issuerName);

    const mcpT0Inv = await mcpChild1.callTool({
      name: "get_invoice",
      arguments: { id: FIXTURE.invoiceId },
    });
    assert.notEqual(mcpT0Inv.isError, true, "MCP t0 get_invoice failed");
    assert.equal(mcpT0Inv.structuredContent?.status, "draft");
    assert.equal(mcpT0Inv.structuredContent?.documentNumber, undefined);

    const mcpT0Link = await mcpChild1.callTool({
      name: "get_invoice_payment_link",
      arguments: { id: FIXTURE.invoiceId },
    });
    assert.notEqual(mcpT0Link.isError, true, "MCP t0 get_invoice_payment_link failed");
    assert.equal(mcpT0Link.structuredContent?.payable, false);
    assert.equal(mcpT0Link.structuredContent?.unavailableReason, "invoice_draft");
    assert.equal(mcpT0Link.structuredContent?.authorizedPortalUrl, null);

    const sdkT0 = await sdkClient.invoices.retrieve(FIXTURE.invoiceId);
    assert.equal(sdkT0.status, "draft");

    const draftPdfRes = await fetch(`${qaServer.baseUrl}/v1/invoices/${FIXTURE.invoiceId}/pdf`, {
      headers: { "X-API-Key": INITIAL_API_KEY },
    });
    assert.equal(draftPdfRes.status, 409, "Draft invoice must not expose an issued PDF snapshot");

    // ------------------------------------------------------------------
    // t1_issued_retry
    // ------------------------------------------------------------------
    const issueRes = await fetch(`${qaServer.baseUrl}/v1/invoices/${FIXTURE.invoiceId}/issue`, {
      method: "POST",
      headers: restHeaders(INITIAL_API_KEY, { "Idempotency-Key": "idem_lumen_issue_0153" }),
    });
    assert.equal(issueRes.status, 200);
    const issueJson = await issueRes.json();
    assert.equal(issueJson.data.documentNumber, FIXTURE.documentNumber);
    assert.equal(issueJson.data.status, "sent");
    assert.equal(issueJson.data.version, 1);

    // Simulated timeout on first send attempt
    const timeoutSendRes = await fetch(`${qaServer.baseUrl}/v1/invoices/${FIXTURE.invoiceId}/send`, {
      method: "POST",
      headers: restHeaders(INITIAL_API_KEY, {
        "Idempotency-Key": IDEMPOTENCY_EMAIL_KEY,
        "X-QA-Simulate-Timeout": "1",
      }),
      body: JSON.stringify({ recipientEmail: "administracion@cafeterialumen.example" }),
    });
    assert.equal(timeoutSendRes.status, 504);

    // Safe retry with the same Idempotency-Key
    const retrySendRes = await fetch(`${qaServer.baseUrl}/v1/invoices/${FIXTURE.invoiceId}/send`, {
      method: "POST",
      headers: restHeaders(INITIAL_API_KEY, { "Idempotency-Key": IDEMPOTENCY_EMAIL_KEY }),
      body: JSON.stringify({ recipientEmail: "administracion@cafeterialumen.example" }),
    });
    assert.equal(retrySendRes.status, 200);
    const retrySendJson = await retrySendRes.json();
    assert.equal(retrySendJson.data.sendStatus, "sent");
    assert.equal(retrySendJson.data.invoiceCount, 1);
    assert.equal(retrySendJson.data.duplicateInvoicesCount, 0);

    // Replay same Idempotency-Key -> still 1 email, 1 invoice
    const replaySendRes = await fetch(`${qaServer.baseUrl}/v1/invoices/${FIXTURE.invoiceId}/send`, {
      method: "POST",
      headers: restHeaders(INITIAL_API_KEY, { "Idempotency-Key": IDEMPOTENCY_EMAIL_KEY }),
      body: JSON.stringify({ recipientEmail: "administracion@cafeterialumen.example" }),
    });
    assert.equal(replaySendRes.status, 200);
    const replaySendJson = await replaySendRes.json();
    assert.equal(replaySendJson.data.replayed, true);
    assert.equal(replaySendJson.data.duplicateInvoicesCount, 0);

    // Boundary 4: Verify RFC 5322 MIME Mailbox attachment SHA-256 & 0 duplicates
    const mailbox = qaServer.getMailbox();
    assert.equal(mailbox.length, 1, "Idempotent email retry must deliver exactly 1 email");
    const decodedEmailPdf = extractPdfAttachmentFromRfc5322(mailbox[0].rawEmail);
    const emailPdfSha256 = sha256Hex(decodedEmailPdf);
    assert.equal(emailPdfSha256, pdfBytesSha256, "Email attachment PDF SHA-256 mismatch");

    // REST PDF @ t1
    const restPdfT1 = Buffer.from(
      await (await fetch(`${qaServer.baseUrl}/v1/invoices/${FIXTURE.invoiceId}/pdf`, {
        headers: { "X-API-Key": INITIAL_API_KEY },
      })).arrayBuffer(),
    );
    const restPdfShaT1 = sha256Hex(restPdfT1);
    assert.equal(restPdfShaT1, pdfBytesSha256);

    // SDK @ t1
    const sdkT1 = await sdkClient.invoices.retrieve(FIXTURE.invoiceId);
    assert.equal(sdkT1.documentNumber, FIXTURE.documentNumber);
    assert.equal(sdkT1.status, "sent");
    const sdkPdfShaT1 = sha256Hex(Buffer.from(await sdkClient.invoices.pdf(FIXTURE.invoiceId)));
    assert.equal(sdkPdfShaT1, pdfBytesSha256);

    // MCP @ t1
    const mcpT1Inv = await mcpChild1.callTool({ name: "get_invoice", arguments: { id: FIXTURE.invoiceId } });
    assert.equal(mcpT1Inv.structuredContent?.status, "sent");
    assert.equal(mcpT1Inv.structuredContent?.documentNumber, FIXTURE.documentNumber);

    const mcpT1Pdf = await mcpChild1.callTool({ name: "get_invoice_pdf", arguments: { id: FIXTURE.invoiceId } });
    assert.notEqual(mcpT1Pdf.isError, true, "MCP t1 get_invoice_pdf failed");
    const mcpT1PdfBytes = Buffer.from(String(mcpT1Pdf.structuredContent?.base64 ?? ""), "base64");
    const mcpT1PdfSha = sha256Hex(mcpT1PdfBytes);
    assert.equal(mcpT1PdfSha, pdfBytesSha256, "MCP t1 PDF bytes SHA-256 mismatch");

    const mcpT1Link = await mcpChild1.callTool({
      name: "get_invoice_payment_link",
      arguments: { id: FIXTURE.invoiceId },
    });
    assert.equal(mcpT1Link.structuredContent?.payable, true);
    assert.equal(mcpT1Link.structuredContent?.amountDue, FIXTURE.total);
    assert.ok(String(mcpT1Link.structuredContent?.authorizedPortalUrl ?? "").startsWith("https://app.frihet.io/pay/"));

    // Portal @ t1
    const portalHtmlT1 = await (await fetch(`${qaServer.baseUrl}/portal/pay/${FIXTURE.documentNumber}`)).text();
    assert.ok(portalHtmlT1.includes("2.238,50"));
    assert.ok(!portalHtmlT1.includes('id="portal-pay-cta" type="button" disabled'));

    // ------------------------------------------------------------------
    // t2_partial_1000
    // ------------------------------------------------------------------
    const pay1Res = await fetch(`${qaServer.baseUrl}/v1/invoices/${FIXTURE.invoiceId}/payments`, {
      method: "POST",
      headers: restHeaders(INITIAL_API_KEY),
      body: JSON.stringify({ amount: FIXTURE.firstPayment, expectedVersion: 1 }),
    });
    assert.equal(pay1Res.status, 200);
    const pay1Json = await pay1Res.json();
    assert.equal(pay1Json.data.status, "partial");
    assert.equal(pay1Json.data.paidAmount, 1000);
    assert.equal(pay1Json.data.outstandingAmount, 1238.5);
    assert.equal(pay1Json.data.version, 2);

    // REST PDF @ t2
    const restPdfT2 = Buffer.from(
      await (await fetch(`${qaServer.baseUrl}/v1/invoices/${FIXTURE.invoiceId}/pdf`, {
        headers: { "X-API-Key": INITIAL_API_KEY },
      })).arrayBuffer(),
    );
    const restPdfShaT2 = sha256Hex(restPdfT2);
    assert.equal(restPdfShaT2, pdfBytesSha256);

    // SDK @ t2
    const sdkT2 = await sdkClient.invoices.retrieve(FIXTURE.invoiceId);
    assert.equal(sdkT2.status, "partial");
    assert.equal(sdkT2.paidAmount, 1000);
    assert.equal(sdkT2.outstandingAmount, 1238.5);

    // Portal @ t2
    const portalHtmlT2 = await (await fetch(`${qaServer.baseUrl}/portal/pay/${FIXTURE.documentNumber}`)).text();
    assert.ok(portalHtmlT2.includes("2.238,50"), "Portal @ t2 missing 2.238,50");
    assert.ok(portalHtmlT2.includes("1.238,50"), "Portal @ t2 missing 1.238,50");
    assert.ok(portalHtmlT2.includes('data-shape="part"'), "Portal @ t2 missing partial StatusCircle");
    assert.ok(portalHtmlT2.includes("44.7%"), "Portal @ t2 missing 44.7%");

    // Optional live browser probe at t2 (will re-check unknown_partial at t5 too, or run both after t2)
    let liveBrowserProbe = { status: liveBrowser ? "pending" : "not_requested" };
    if (liveBrowser) {
      liveBrowserProbe = await runLiveBrowserProbe(qaServer.baseUrl);
    }

    // MCP @ t2
    const mcpT2Inv = await mcpChild1.callTool({ name: "get_invoice", arguments: { id: FIXTURE.invoiceId } });
    assert.equal(mcpT2Inv.structuredContent?.status, "partial");
    assert.equal(mcpT2Inv.structuredContent?.paidAmount, 1000);
    assert.equal(mcpT2Inv.structuredContent?.outstandingAmount, 1238.5);

    const mcpT2Pdf = await mcpChild1.callTool({ name: "get_invoice_pdf", arguments: { id: FIXTURE.invoiceId } });
    assert.notEqual(mcpT2Pdf.isError, true);
    const mcpT2PdfSha = sha256Hex(Buffer.from(String(mcpT2Pdf.structuredContent?.base64 ?? ""), "base64"));
    assert.equal(mcpT2PdfSha, pdfBytesSha256, "MCP t2 PDF bytes SHA-256 mismatch");

    const mcpT2Link = await mcpChild1.callTool({
      name: "get_invoice_payment_link",
      arguments: { id: FIXTURE.invoiceId },
    });
    assert.equal(mcpT2Link.structuredContent?.amountPaid, 1000);
    assert.equal(mcpT2Link.structuredContent?.amountDue, 1238.5);
    assert.equal(mcpT2Link.structuredContent?.payable, true);

    // ------------------------------------------------------------------
    // t3_cas_409_and_401_refresh
    // ------------------------------------------------------------------
    const staleCasRes = await fetch(`${qaServer.baseUrl}/v1/invoices/${FIXTURE.invoiceId}/payments`, {
      method: "POST",
      headers: restHeaders(INITIAL_API_KEY),
      body: JSON.stringify({ amount: FIXTURE.secondPayment, expectedVersion: 1 }),
    });
    assert.equal(staleCasRes.status, 409, "Expected 409 Conflict on stale expectedVersion=1");
    const staleCasJson = await staleCasRes.json();
    assert.equal(staleCasJson.currentVersion, 2);
    assert.equal(staleCasJson.remaining, 1238.5);

    // Expire initial key -> verify 401 across REST, SDK, and MCP child 1
    qaServer.revokeKey(INITIAL_API_KEY);

    const expiredRestRes = await fetch(`${qaServer.baseUrl}/v1/invoices/${FIXTURE.invoiceId}/payments`, {
      method: "POST",
      headers: restHeaders(INITIAL_API_KEY),
      body: JSON.stringify({ amount: FIXTURE.secondPayment, expectedVersion: 2 }),
    });
    assert.equal(expiredRestRes.status, 401, "Expected 401 on revoked API key");

    let sdk401Caught = false;
    try {
      const expiredSdk = sdkAdapter.makeClient(EXPIRED_API_KEY);
      await expiredSdk.invoices.retrieve(FIXTURE.invoiceId);
    } catch (err) {
      sdk401Caught = sdkAdapter.isAuth401Error(err);
    }
    assert.equal(sdk401Caught, true, "SDK must surface 401 AuthenticationError on expired key");

    const mcp401Res = await mcpChild1.callTool({ name: "get_invoice", arguments: { id: FIXTURE.invoiceId } });
    assert.equal(mcp401Res.isError, true, "MCP child must fail closed on 401 expired key");
    await mcpChild1.close();
    mcpChild1 = null;

    // Refresh key on SDK & switch to MCP child 2 with refreshed key
    sdkClient = sdkAdapter.makeClient(REFRESHED_API_KEY);
    mcpChild2 = await mcpChild2Promise;
    const mcpRefreshedInv = await mcpChild2.callTool({ name: "get_invoice", arguments: { id: FIXTURE.invoiceId } });
    assert.notEqual(mcpRefreshedInv.isError, true, "MCP child with refreshed key failed");
    assert.equal(mcpRefreshedInv.structuredContent?.version, 2);
    assert.equal(mcpRefreshedInv.structuredContent?.outstandingAmount, 1238.5);

    // ------------------------------------------------------------------
    // t4_paid_full
    // ------------------------------------------------------------------
    const pay2Res = await fetch(`${qaServer.baseUrl}/v1/invoices/${FIXTURE.invoiceId}/payments`, {
      method: "POST",
      headers: restHeaders(REFRESHED_API_KEY),
      body: JSON.stringify({ amount: FIXTURE.secondPayment, expectedVersion: 2 }),
    });
    assert.equal(pay2Res.status, 200);
    const pay2Json = await pay2Res.json();
    assert.equal(pay2Json.data.status, "paid");
    assert.equal(pay2Json.data.paidAmount, 2238.5);
    assert.equal(pay2Json.data.outstandingAmount, 0);
    assert.equal(pay2Json.data.version, 3);

    // REST PDF @ t4
    const restPdfT4 = Buffer.from(
      await (await fetch(`${qaServer.baseUrl}/v1/invoices/${FIXTURE.invoiceId}/pdf`, {
        headers: { "X-API-Key": REFRESHED_API_KEY },
      })).arrayBuffer(),
    );
    const restPdfShaT4 = sha256Hex(restPdfT4);
    assert.equal(restPdfShaT4, pdfBytesSha256);
    assert.ok(restPdfShaT1 === restPdfShaT2 && restPdfShaT2 === restPdfShaT4, "PDF SHA-256 drifted across lifecycle");

    // SDK @ t4
    const sdkT4 = await sdkClient.invoices.retrieve(FIXTURE.invoiceId);
    assert.equal(sdkT4.status, "paid");
    assert.equal(sdkT4.paidAmount, 2238.5);
    assert.equal(sdkT4.outstandingAmount, 0);

    // Portal @ t4
    const portalHtmlT4 = await (await fetch(`${qaServer.baseUrl}/portal/pay/${FIXTURE.documentNumber}`)).text();
    assert.ok(portalHtmlT4.includes("0,00"), "Portal @ t4 missing 0,00");
    assert.ok(portalHtmlT4.includes('data-shape="full"'), "Portal @ t4 missing full StatusCircle");
    assert.ok(portalHtmlT4.includes("disabled"), "Portal @ t4 CTA must be disabled when paid");

    // MCP @ t4
    const mcpT4Inv = await mcpChild2.callTool({ name: "get_invoice", arguments: { id: FIXTURE.invoiceId } });
    assert.equal(mcpT4Inv.structuredContent?.status, "paid");
    assert.equal(mcpT4Inv.structuredContent?.outstandingAmount, 0);

    const mcpT4Pdf = await mcpChild2.callTool({ name: "get_invoice_pdf", arguments: { id: FIXTURE.invoiceId } });
    assert.notEqual(mcpT4Pdf.isError, true);
    const mcpT4PdfSha = sha256Hex(Buffer.from(String(mcpT4Pdf.structuredContent?.base64 ?? ""), "base64"));
    assert.equal(mcpT4PdfSha, pdfBytesSha256, "MCP t4 PDF bytes SHA-256 mismatch");

    const mcpT4Link = await mcpChild2.callTool({
      name: "get_invoice_payment_link",
      arguments: { id: FIXTURE.invoiceId },
    });
    assert.equal(mcpT4Link.structuredContent?.payable, false);
    assert.equal(mcpT4Link.structuredContent?.amountDue, 0);
    assert.equal(mcpT4Link.structuredContent?.unavailableReason, "already_paid");
    assert.equal(mcpT4Link.structuredContent?.authorizedPortalUrl, null);

    // ------------------------------------------------------------------
    // t5_unknown_partial_fail_closed
    // ------------------------------------------------------------------
    const portalHtmlT5 = await (
      await fetch(`${qaServer.baseUrl}/portal/pay/${FIXTURE.documentNumber}?mode=unknown_partial`)
    ).text();
    assert.ok(portalHtmlT5.includes('id="portal-pay-cta" type="button" disabled'), "Portal @ t5 CTA must be disabled");
    assert.ok(portalHtmlT5.includes("Saldo parcial sin importe"), "Portal @ t5 missing fail-closed message");

    const mcpT5Inv = await mcpChild2.callTool({
      name: "get_invoice",
      arguments: { id: FIXTURE.unknownPartialInvoiceId },
    });
    assert.equal(mcpT5Inv.structuredContent?.status, "partial");
    assert.equal(mcpT5Inv.structuredContent?.paidAmount, undefined);

    const mcpT5Link = await mcpChild2.callTool({
      name: "get_invoice_payment_link",
      arguments: { id: FIXTURE.unknownPartialInvoiceId },
    });
    assert.equal(mcpT5Link.structuredContent?.authorityState, "unknown");
    assert.equal(mcpT5Link.structuredContent?.totalAmount, null);
    assert.equal(mcpT5Link.structuredContent?.amountPaid, null);
    assert.equal(mcpT5Link.structuredContent?.amountDue, null);
    assert.equal(mcpT5Link.structuredContent?.payable, false);
    assert.equal(mcpT5Link.structuredContent?.unavailableReason, "authority_state_unknown");
    assert.equal(mcpT5Link.structuredContent?.authorizedPortalUrl, null);

    // ------------------------------------------------------------------
    // Boundary 7: SSE / Pulse Events stream verification
    // ------------------------------------------------------------------
    const sseEvents = await sseCollector.waitForCount(2, 2000);
    assert.equal(sseEvents.length, 2, `Expected 2 deduplicated SSE events, got ${sseEvents.length}`);
    assert.deepEqual(
      sseEvents.map((e) => e.id),
      ["evt_seq_1", "evt_seq_2"],
    );
    const pulseReplay = qaServer.getPulseReplay();
    assert.equal(pulseReplay.events.length, 2);

    const cmoAssetsProbe = liveCmoAssets
      ? await runLiveCmoAssetsProbe()
      : { status: "not_requested", assets: null };

    const deterministicReport = {
      artifactVersion: "lumen-live-qa-2027-v1",
      fixtureId: FIXTURE.fixtureId,
      syntheticOnly: true,
      boundariesExecuted: 7,
      momentsVerified: [
        "t0_draft",
        "t1_issued_retry",
        "t2_partial_1000",
        "t3_cas_409_and_401_refresh",
        "t4_paid_full",
        "t5_unknown_partial_fail_closed",
      ],
      boundary1_pdfBinary: {
        headerPrefix: "%PDF-1.4",
        trailerSuffix: "%%EOF",
        byteLength: pdfByteLength,
        pdfBytesSha256,
        immutableAcrossIssuedPartialPaid:
          restPdfShaT1 === pdfBytesSha256
          && restPdfShaT2 === pdfBytesSha256
          && restPdfShaT4 === pdfBytesSha256,
      },
      boundary2_restServer: {
        authHeader: "X-API-Key",
        draftPdfBlockedStatus: 409,
        casStaleExpectedVersionStatus: 409,
        revokedKeyStatus: 401,
        refreshedKeyResumedStatus: 200,
        finalVersion: 3,
        finalStatus: "paid",
        finalOutstandingAmount: 0,
      },
      boundary3_sdkContract: {
        installedSdkPathChecked: INSTALLED_SDK_REL,
        supportedModes: ["real_installed_sdk", "contract_fallback_offline"],
        t0Status: sdkT0.status,
        t1Status: sdkT1.status,
        t1PdfShaMatchesCanonical: sdkPdfShaT1 === pdfBytesSha256,
        t2Status: sdkT2.status,
        t2PaidAmount: sdkT2.paidAmount,
        t2OutstandingAmount: sdkT2.outstandingAmount,
        t3Auth401Caught: sdk401Caught,
        t4Status: sdkT4.status,
        t4OutstandingAmount: sdkT4.outstandingAmount,
      },
      boundary4_qaMimeMailbox: {
        format: "RFC5322_multipart_mixed",
        simulatedTimeoutsBeforeRetry: qaServer.getSimulatedSendTimeouts(),
        emailsDeliveredCount: mailbox.length,
        invoiceCount: qaServer.getInvoiceCount(),
        duplicateInvoicesCount: Math.max(0, qaServer.getInvoiceCount() - 1),
        idempotentReplayReturnedFlag: replaySendJson.data.replayed,
        decodedAttachmentSha256MatchesCanonical: emailPdfSha256 === pdfBytesSha256,
      },
      boundary5_portalHtmlDom: {
        route: `/portal/pay/${FIXTURE.documentNumber}`,
        t1TotalDisplayed: "2.238,50",
        t2RemainingDisplayed: "1.238,50",
        t2StatusCircleShape: "part",
        t2PaidPercentLabel: "44.7%",
        t4RemainingDisplayed: "0,00",
        t4StatusCircleShape: "full",
        t4CtaDisabled: true,
        t5UnknownPartialCtaDisabled: true,
        t5UnknownPartialMessage: "Saldo parcial sin importe",
      },
      boundary6_mcpOutOfProcessChild: {
        entrypoint: "dist/index.js",
        fetchRouter: "scripts/qa-local-fetch-router.mjs",
        originRouted: "https://qa-sandbox.frihet.io/v1",
        businessName: mcpCtxRes.structuredContent?.business?.name,
        t0DraftPayable: mcpT0Link.structuredContent?.payable,
        t0DraftUnavailableReason: mcpT0Link.structuredContent?.unavailableReason,
        t1PdfBase64ShaMatchesCanonical: mcpT1PdfSha === pdfBytesSha256,
        t2PdfBase64ShaMatchesCanonical: mcpT2PdfSha === pdfBytesSha256,
        t2PaymentLinkAmountDue: mcpT2Link.structuredContent?.amountDue,
        t3ExpiredKeyFailedClosed: mcp401Res.isError === true,
        t3RefreshedChildRecovered: mcpRefreshedInv.structuredContent?.outstandingAmount === 1238.5,
        t4PdfBase64ShaMatchesCanonical: mcpT4PdfSha === pdfBytesSha256,
        t4PaymentLinkUnavailableReason: mcpT4Link.structuredContent?.unavailableReason,
        t5UnknownPartialAuthorityState: mcpT5Link.structuredContent?.authorityState,
        t5UnknownPartialAmountDue: mcpT5Link.structuredContent?.amountDue,
        t5UnknownPartialPayable: mcpT5Link.structuredContent?.payable,
      },
      boundary7_ssePulseEvents: {
        streamPath: "/v1/events/stream",
        deduplicatedEventsCount: sseEvents.length,
        duplicateEventsCount: 0,
        cursors: sseEvents.map((e) => e.id),
        topics: sseEvents.map((e) => e.data?.topic),
      },
    };

    return {
      deterministicReport,
      runtime: {
        sdkMode: sdkAdapter.sdkMode,
        cmoAssetsProbe,
        liveBrowserProbe,
      },
    };
  } finally {
    if (!mcpChild2 && mcpChild2Promise) {
      mcpChild2 = await mcpChild2Promise.catch(() => null);
    }
    await Promise.allSettled([
      sseCollector ? sseCollector.close() : Promise.resolve(),
      mcpChild1 ? mcpChild1.close() : Promise.resolve(),
      mcpChild2 ? mcpChild2.close() : Promise.resolve(),
      qaServer.close(),
    ]);
  }
}

async function main(argv) {
  const isCheck = argv.includes("--check");
  const isWrite = argv.includes("--write");
  if (!isCheck && !isWrite) {
    console.error("Usage: node scripts/verify-lumen-live-qa-integration.mjs (--write | --check) [--live-cmo-assets] [--live-browser]");
    process.exit(1);
  }
  const liveCmoAssets = argv.includes("--live-cmo-assets");
  const liveBrowser = argv.includes("--live-browser");

  const t0 = performance.now();
  const { deterministicReport, runtime } = await runLumenLiveQaIntegration({
    liveCmoAssets,
    liveBrowser,
  });
  const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;

  const rendered = JSON.stringify(deterministicReport, null, 2) + "\n";

  if (isWrite) {
    mkdirSync(path.dirname(ARTIFACT_PATH), { recursive: true });
    writeFileSync(ARTIFACT_PATH, rendered, "utf8");
    console.log(
      JSON.stringify(
        {
          mode: "write",
          artifactPath: ARTIFACT_PATH,
          elapsedMs,
          boundariesExecuted: deterministicReport.boundariesExecuted,
          momentsVerified: deterministicReport.momentsVerified.length,
          pdfByteLength: deterministicReport.boundary1_pdfBinary.byteLength,
          pdfBytesSha256: deterministicReport.boundary1_pdfBinary.pdfBytesSha256,
          sdkMode: runtime.sdkMode,
          deduplicatedEventsCount: deterministicReport.boundary7_ssePulseEvents.deduplicatedEventsCount,
          cmoAssetsProbe: runtime.cmoAssetsProbe,
          liveBrowserProbe: runtime.liveBrowserProbe,
        },
        null,
        2,
      ),
    );
    return;
  }

  assert.ok(existsSync(ARTIFACT_PATH), `Missing conformance file: ${ARTIFACT_PATH}`);
  const committed = JSON.parse(readFileSync(ARTIFACT_PATH, "utf8"));
  assert.deepEqual(
    deterministicReport,
    committed,
    "docs/conformance/lumen-live-qa-2027.json is stale — run with --write",
  );
  console.log(
    JSON.stringify(
      {
        mode: "check",
        status: "PASS",
        elapsedMs,
        boundariesExecuted: deterministicReport.boundariesExecuted,
        momentsVerified: deterministicReport.momentsVerified.length,
        pdfByteLength: deterministicReport.boundary1_pdfBinary.byteLength,
        pdfBytesSha256: deterministicReport.boundary1_pdfBinary.pdfBytesSha256,
        sdkMode: runtime.sdkMode,
        emailsDeliveredCount: deterministicReport.boundary4_qaMimeMailbox.emailsDeliveredCount,
        duplicateInvoicesCount: deterministicReport.boundary4_qaMimeMailbox.duplicateInvoicesCount,
        deduplicatedEventsCount: deterministicReport.boundary7_ssePulseEvents.deduplicatedEventsCount,
        cmoAssetsProbe: runtime.cmoAssetsProbe,
        liveBrowserProbe: runtime.liveBrowserProbe,
      },
      null,
      2,
    ),
  );
}

const isEntrypoint =
  typeof process.argv[1] === "string"
  && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href;

if (isEntrypoint) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
