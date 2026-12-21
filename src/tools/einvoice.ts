/**
 * E-Invoicing tools for the Frihet MCP server.
 *
 * Wired to real CF endpoints at api.frihet.io/v1/invoices/:id/einvoice/*.
 *
 * The 5 per-invoice routes below exist in the public API:
 * einvoice/export, face/submit, face/status, ticketbai/submit, ticketbai/status.
 * On a successful fetch the tools return the real CF response unchanged.
 *
 * A 404 of those five means that the API did not find something it needs, usually the
 * invoice or its submission, and the tool says so. The four tools whose routes the API does not have (send, status,
 * validate, export-datev) answer "unavailable" to a 404; capability truth labels them unavailable and their
 * descriptions open with "NOT DEPLOYED" (public issue #442). Any other failure (4xx, 5xx,
 * network) is re-thrown and surfaced as a tool error: a real signature or submission
 * failure MUST NEVER look like a success.
 *
 * All 10 tools use the shared withToolLogging wrapper (Langfuse tracing applied
 * globally via patchServerWithTracing in register-all.ts).
 *
 * Trace names prefix: mcp.einvoice.*
 * Original 4 CF endpoints: https://api.frihet.io/v1/einvoice/{send,status,validate,export-datev}
 * Per-invoice routes of the public API:
 *   POST /v1/invoices/:id/einvoice/export  — export XML in specific format (signed Facturae etc.)
 *   POST /v1/invoices/:id/face/submit      — Spain B2G FACe portal submission
 *   GET  /v1/invoices/:id/face/status      — FACe submission status
 *   POST /v1/invoices/:id/ticketbai/submit — Basque Country TicketBAI (Bizkaia/Gipuzkoa/Araba)
 *   GET  /v1/invoices/:id/ticketbai/status — TicketBAI submission status
 *   POST /v1/invoices/:id/ksef/submit      — Poland KSeF (stub — endpoint not yet exposed; returns unavailable)
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import type { IFrihetClient } from "../client-interface.js";
import { FrihetApiError } from "../client.js";
import {
  withToolLogging,
  mutateContent,
  getContent,
  READ_ONLY_ANNOTATIONS,
  CREATE_ANNOTATIONS,
  UPDATE_ANNOTATIONS,
} from "./shared.js";

const demoLine = (result: object): string =>
  (result as { _demo?: unknown })._demo === true ? "Simulated answer of the demo mode: no submission was made.\n" : "";

/* ------------------------------------------------------------------ */
/*  Honest "backend endpoint not yet available" result                  */
/* ------------------------------------------------------------------ */

/**
 * Build an HONEST unavailable result for a tool whose backend endpoint is not
 * yet deployed.
 *
 * NORTH #2: a tool that returns a fake-success stub on a backend 404 is a HOLE —
 * an AI agent receives fabricated data (a queued workflow, a valid XML, a DATEV
 * file URL) and reports success. SOUL §16: removing that drama is the whole
 * point. So instead of fabricating a plausible-looking payload we return an
 * explicit error result:
 *   - `isError: true`            → the MCP client/agent treats it as a failure
 *   - `_unavailable: true`       → machine-readable marker (also drives the
 *                                  observability downgrade in observability.ts)
 *   - `_plannedEndpoint`         → which REST endpoint will back this when live
 *
 * The agent gets the truth ("not available yet"), never fabricated business data.
 */
function unavailableResult(opts: {
  tool: string;
  plannedEndpoint: string;
  what: string;
  workaround?: string;
}): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: Record<string, unknown>;
  isError: true;
} {
  const note =
    `${opts.what} is not yet available: the backend endpoint ` +
    `${opts.plannedEndpoint} is not deployed. No data was produced — this is an ` +
    `honest "unavailable" response, NOT a stub success. ` +
    (opts.workaround ? opts.workaround + " " : "") +
    `/ Esta operación aún no está disponible: el endpoint ${opts.plannedEndpoint} ` +
    `no está desplegado. No se ha generado ningún dato.`;
  return {
    content: [{ type: "text" as const, text: `Unavailable — ${opts.what}.\n${note}` }],
    structuredContent: {
      _unavailable: true,
      _note: note,
      _plannedEndpoint: opts.plannedEndpoint,
      tool: opts.tool,
    },
    isError: true,
  };
}

/** A 404 of a route that exists: the API did not find the record. No data: the output schemas have no place for this. */
function notFoundResult(en: string, es: string): { content: Array<{ type: "text"; text: string }>; isError: true } {
  return { content: [{ type: "text", text: `Error: ${en} / ${es}` }], isError: true };
}

/** Error codes the shared handler (handleToolError in ./shared.ts) reads as "outcome unknown", whatever the status. */
const OUTCOME_UNKNOWN_CODES: ReadonlySet<string> = new Set([
  "request_timeout",
  "network_error",
  "response_timeout",
  "invalid_response_after_success",
]);

/**
 * The shared handler's "outcome unknown" reading (handleToolError in ./shared.ts), on typed fields only,
 * plus a 501: the shared handler reads a 501 as a definite "not implemented", but for a TicketBAI submission
 * nothing in this repository proves that a 501 came before anything reached the Hacienda Foral, so it stays
 * fail-closed.
 */
function isOutcomeUnknown(status: unknown, code: string): boolean {
  return OUTCOME_UNKNOWN_CODES.has(code)
    || (typeof status === "number" && status >= 500 && status <= 599)
    || (status === 409 && code.toUpperCase() === "IDEMPOTENCY_REQUEST_IN_PROGRESS");
}

/** A refusal whose cause the answer does not carry. Text only, like notFoundResult. */
function refusedResult(en: string, es: string): { content: Array<{ type: "text"; text: string }>; isError: true } {
  return { content: [{ type: "text", text: `Error: ${en} / ${es}` }], isError: true };
}

/* ------------------------------------------------------------------ */
/*  Shared format union                                                 */
/* ------------------------------------------------------------------ */

/**
 * All supported e-invoice formats.
 *
 * | Format                  | Standard  | Markets                  | Notes                                              |
 * |-------------------------|-----------|--------------------------|---------------------------------------------------|
 * | xrechnung-cii           | EN16931   | Germany (DE mandatory)   | CII syntax, official DE B2G format                |
 * | xrechnung-ubl           | EN16931   | Germany (DE mandatory)   | UBL 2.1 syntax, alternative DE B2G                |
 * | facturx-en16931         | EN16931   | France, EU               | PDF/A-3 embedded XML, Factur-X EN16931 profile     |
 * | facturx-extended        | EN16931+  | France, EU               | Factur-X Extended — extra logistics/trade fields   |
 * | facturx-basic           | EN16931   | France, EU               | Factur-X Basic — reduced field set                 |
 * | facturx-minimum         | EN16931   | France, EU               | Factur-X Minimum — summary invoices only           |
 * | fatturapa               | SDI       | Italy (IT mandatory)     | XML FatturaPA — sent via SDI interchange hub       |
 * | ubl                     | UBL 2.1   | EU/global                | Generic UBL — use when no country-specific needed  |
 * | cii                     | UN/CEFACT | EU/global                | Generic CII — Cross Industry Invoice XML           |
 * | peppol-bis-3            | PEPPOL    | EU/Nordic/AU/SG          | PEPPOL BIS Billing 3.0 — B2B/B2G network          |
 * | facturae               | Facturae  | Spain (ES B2G mandatory) | Facturae 3.2.x — AEAT/FACe submission              |
 */
export const eInvoiceFormatSchema = z.enum([
  "xrechnung-cii",
  "xrechnung-ubl",
  "facturx-en16931",
  "facturx-extended",
  "facturx-basic",
  "facturx-minimum",
  "fatturapa",
  "ubl",
  "cii",
  "peppol-bis-3",
  "facturae",
]);

export type EInvoiceFormat = z.infer<typeof eInvoiceFormatSchema>;

/** Export is narrower than dispatch/validation. The ERP public export API
 * exposes Factur-X EN16931 only; accepting Extended/Basic/Minimum here and
 * silently mapping them to EN16931 would produce the wrong fiscal profile. */
export const eInvoiceExportFormatSchema = z.enum([
  "xrechnung-cii",
  "xrechnung-ubl",
  "facturx-en16931",
  "fatturapa",
  "ubl",
  "cii",
  "peppol-bis-3",
  "fa-2-ksef",
  "facturae",
]);

/* ------------------------------------------------------------------ */
/*  Output schemas                                                      */
/* ------------------------------------------------------------------ */

export const sendEInvoiceOutput = z.object({
  workflowRunId: z.string().describe("Hatchet workflow run ID for polling status"),
  status: z.literal("queued").describe("Always 'queued' for async dispatch"),
  estimatedCompletionSec: z.number().describe("Estimated seconds until the workflow completes"),
}).passthrough();

export const eInvoiceStatusOutput = z.object({
  status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]),
  step: z.string().describe("Current or last workflow step name"),
  error: z.string().optional().describe("Error message if status is 'failed'"),
  ackId: z.string().optional().describe("Network acknowledgement ID (PEPPOL SBDH / SDI protocol ID / etc.)"),
  pdfA3Url: z.string().optional().describe("Signed URL to download the PDF/A-3 envelope (Factur-X only)"),
  xmlUrl: z.string().optional().describe("Signed URL to download the raw XML file"),
}).passthrough();

export const validateEInvoiceOutput = z.object({
  valid: z.boolean().describe("Whether the XML passes all validation rules"),
  errors: z.array(z.object({
    severity: z.string().describe("'error' | 'warning' | 'info'"),
    location: z.string().describe("XPath or element path where the issue was found"),
    message: z.string().describe("Human-readable validation message"),
    rule: z.string().describe("Rule ID (e.g. 'BR-01', 'PEPPOL-EN16931-R001')"),
  })).describe("List of validation findings (empty if valid)"),
  validator: z.enum(["kosit", "mustang", "xsd", "schematron"]).describe("Validation engine used"),
  durationMs: z.number().describe("Validation duration in milliseconds"),
}).passthrough();

export const exportDatevOutput = z.object({
  fileUrl: z.string().describe("Signed URL to download the DATEV EXTF file"),
  filename: z.string().describe("Suggested filename (e.g. EXTF_Buchungsstapel_2026-01.csv)"),
  rowCount: z.number().describe("Number of accounting rows in the export"),
  fiscalPeriod: z.string().describe("Fiscal period covered (e.g. '2026-01' or '2026-Q1')"),
  encoding: z.literal("cp1252").describe("File encoding — always CP1252 per DATEV EXTF spec"),
}).passthrough();

/* Output schemas of the per-invoice routes: fields match the API response.
 * No fabricated fields. */

export const einvoiceExportOutput = z.object({
  xml: z.string().describe("Raw e-invoice XML content (the document itself, returned inline by the CF)"),
  contentType: z.string().describe("MIME type of the XML payload (application/xml)"),
  filename: z.string().describe("Suggested filename (e.g. INV-2026-001_Facturae.xml)"),
  signed: z.boolean().describe("Whether XAdES signature was applied (Facturae + signed=true only)"),
  format: z.string().describe("E-invoice format used (echoes the requested format)"),
}).passthrough();

export const faceSubmitOutput = z.object({
  status: z.literal("submitted").describe("Submission accepted by FACe (the CF returns an error otherwise)"),
  numeroRegistro: z.string().describe("FACe registration number (número de registro) returned by the portal"),
  codigo: z.string().describe("FACe result code returned by the portal (resultado.codigo)"),
  descripcion: z.string().describe("Human-readable FACe result description (resultado.descripcion)"),
  idempotent: z.boolean().optional().describe("True if this echoes a prior already-registered submission (no resubmission occurred)"),
}).passthrough();

export const faceStatusOutput = z.object({
  numeroRegistro: z.string().describe("FACe registration number for this submission"),
  estadoTramitacion: z.string().nullable().describe("FACe processing-state code (estado de tramitación)"),
  codigo: z.string().nullable().describe("FACe status code (e.g. '1200'=Registrada, '1400'=Contabilizada, '3100'=Rechazada)"),
  descripcion: z.string().nullable().describe("Human-readable FACe status description"),
  motivo: z.string().nullable().describe("Reason/motive associated with the current status (e.g. rejection motive)"),
}).passthrough();

export const ticketbaiSubmitOutput = z.object({
  accepted: z.boolean().describe("Whether the hacienda foral accepted the submission"),
  csv: z.string().describe("CSV (Código Seguro de Verificación) returned by the hacienda foral"),
  tbaiIdentifier: z.string().describe("TicketBAI identifier (TBAI-XXXXX) returned by the hacienda foral"),
  qrUrl: z.string().describe(
    "QR code URL of the accepted submission. The answer does not say whether the test or the production environment issued it: " +
    "print it on an invoice only when a person has confirmed that this submission went to the production environment",
  ),
  idempotent: z.boolean().optional().describe("True if this echoes a prior already-accepted submission (no resubmission occurred)"),
}).passthrough();

export const ticketbaiStatusOutput = z.object({
  accepted: z.boolean().describe("Whether the submission has been accepted by the hacienda foral"),
  csv: z.string().describe("CSV (Código Seguro de Verificación) for the submission"),
  tbaiIdentifier: z.string().describe("TicketBAI identifier"),
  estado: z.string().describe(
    "Status value stored with the submission. Only accepted submissions are stored, so any other value can come only from an older record",
  ),
  qrUrl: z.string().nullable().describe(
    "QR code URL of the stored submission (null if not available). The record does not say whether the test or the production environment issued it: " +
    "print it on an invoice only when a person has confirmed that this submission went to the production environment",
  ),
  submittedAt: z.string().nullable().describe("ISO 8601 timestamp the submission was recorded (null if unknown)"),
  errors: z.array(z.string()).nullable().describe(
    "Error messages stored with the submission (null if none). Rejected submissions are not stored, so this field does not show " +
    "why a submission was rejected; errors of a rejection can come only from an older record",
  ),
}).passthrough();

export const kSeFSubmitOutput = z.object({
  _notImplemented: z.boolean().optional().describe("Always true — KSeF endpoint not yet exposed as a live API"),
  _note: z.string().optional().describe("Guidance on when the tool activates"),
  _plannedEndpoint: z.string().optional().describe("Planned REST endpoint path"),
  invoiceId: z.string().optional(),
  mode: z.string().optional(),
}).passthrough();

/* ------------------------------------------------------------------ */
/*  Tool registration                                                   */
/* ------------------------------------------------------------------ */

export function registerEInvoiceTools(server: McpServer, _client: IFrihetClient): void {
  // -- send_einvoice --

  server.registerTool(
    "send_einvoice",
    {
      title: "Send E-Invoice",
      description:
        "NOT DEPLOYED: the public API has no e-invoice dispatch route, so this tool sends nothing; use einvoice_export for the XML. Planned behaviour follows. " +
        "Dispatch an e-invoice to the recipient via the selected transport channel. " +
        "Returns immediately with a workflowRunId — use get_einvoice_status to poll until completion. " +
        "\n\n" +
        "Supported formats (11 total):\n" +
        "  • xrechnung-cii — XRechnung CII syntax (Germany B2G mandatory)\n" +
        "  • xrechnung-ubl — XRechnung UBL 2.1 syntax (Germany B2G alternative)\n" +
        "  • facturx-en16931 — Factur-X EN16931 PDF/A-3 (France, EU)\n" +
        "  • facturx-extended — Factur-X Extended with trade/logistics fields (France, EU)\n" +
        "  • facturx-basic — Factur-X Basic reduced field set (France, EU)\n" +
        "  • facturx-minimum — Factur-X Minimum for summary invoices (France, EU)\n" +
        "  • fatturapa — FatturaPA XML via SDI hub (Italy mandatory)\n" +
        "  • ubl — Generic UBL 2.1 XML (EU/global)\n" +
        "  • cii — Generic CII Cross Industry Invoice (EU/global)\n" +
        "  • peppol-bis-3 — PEPPOL BIS Billing 3.0 network (EU/Nordic/AU/SG)\n" +
        "  • facturae — Facturae 3.2.x (Spain B2G via FACe/AEAT mandatory)\n" +
        "\n" +
        "Dispatch modes:\n" +
        "  • email — attach XML/PDF and send via Resend to client email on file\n" +
        "  • chorus_pro — submit to French Chorus Pro portal (facturx-* only)\n" +
        "  • sdi — submit to Italian SDI hub (fatturapa only)\n" +
        "  • peppol — transmit via PEPPOL access point (peppol-bis-3 only)\n" +
        "  • download — generate and return a signed download URL only\n" +
        "\n" +
        "If the dispatch backend is not deployed for this workspace, returns an honest 'unavailable' response — never fabricated workflow data. " +
        "/ Envia una factura electronica al destinatario mediante el canal de transporte seleccionado. " +
        "Devuelve de forma asincrona — consultar get_einvoice_status para seguimiento.",
      annotations: CREATE_ANNOTATIONS,
      inputSchema: {
        invoiceId: z.string().describe("Frihet invoice ID to dispatch / ID de la factura a enviar"),
        format: eInvoiceFormatSchema.describe(
          "E-invoice format. Choose based on recipient country and channel: " +
          "DE→xrechnung-cii/ubl, FR→facturx-*, IT→fatturapa, ES B2G→facturae, EU PEPPOL→peppol-bis-3, " +
          "generic→ubl or cii / Formato de factura electronica.",
        ),
        dispatchMode: z.enum(["email", "chorus_pro", "sdi", "peppol", "download"]).describe(
          "Transport channel: email=send via Resend, chorus_pro=French portal, sdi=Italian SDI hub, " +
          "peppol=PEPPOL network, download=generate URL only / Canal de transporte.",
        ),
      },
      outputSchema: sendEInvoiceOutput,
    },
    async ({ invoiceId, format, dispatchMode }) =>
      withToolLogging("send_einvoice", async () => {
        const plannedEndpoint = "/v1/einvoice/send";
        try {
          const result = await (_client as IFrihetClientWithEInvoice).sendEInvoice({ invoiceId, format, dispatchMode });
          return {
            content: [
              mutateContent(
                `E-invoice queued:\n` +
                `  Invoice: ${invoiceId}\n` +
                `  Format: ${format}\n` +
                `  Dispatch: ${dispatchMode}\n` +
                `  WorkflowRunId: ${result.workflowRunId}\n` +
                `  Status: ${result.status}\n` +
                `  Estimated: ~${result.estimatedCompletionSec}s\n\n` +
                `Use get_einvoice_status with the workflowRunId to poll for completion.`,
              ),
            ],
            structuredContent: result as unknown as Record<string, unknown>,
          };
        } catch (err: unknown) {
          if (isNotFoundError(err)) {
            // HONEST unavailable — the /v1/einvoice/send transport endpoint is
            // genuinely absent (not deployed). Do NOT fabricate a queued workflow.
            return unavailableResult({
              tool: "send_einvoice",
              plannedEndpoint,
              what: "E-invoice dispatch",
              workaround:
                "Use einvoice_export to produce the XML, then face_submit (Spain B2G): face_submit defaults to production mode, " +
                "which files the invoice with FACe for real when the workspace has a certificate loaded, so confirm with a person " +
                "before calling it. ticketbai_submit sends nothing unless the workspace already has a TicketBAI integration.",
            });
          }
          throw err;
        }
      }),
  );

  // -- get_einvoice_status --

  server.registerTool(
    "get_einvoice_status",
    {
      title: "Get E-Invoice Status",
      description:
        "NOT DEPLOYED: the public API has no e-invoice dispatch status route, so this tool returns no status. Planned behaviour follows. " +
        "Poll the status of an e-invoice dispatch workflow. " +
        "Returns current step, ack ID (network confirmation), and download URLs once complete. " +
        "Poll every 5–10 seconds until status is 'succeeded', 'failed', or 'cancelled'. " +
        "\n\n" +
        "If the status backend is not deployed for this workspace, returns an honest 'unavailable' response — never a fabricated status. " +
        "/ Consulta el estado de un flujo de envio de factura electronica.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        workflowRunId: z.string().describe("Hatchet workflow run ID returned by send_einvoice / ID del run de workflow"),
      },
      outputSchema: eInvoiceStatusOutput,
    },
    async ({ workflowRunId }) =>
      withToolLogging("get_einvoice_status", async () => {
        const plannedEndpoint = `/v1/einvoice/status/${workflowRunId}`;
        try {
          const result = await (_client as IFrihetClientWithEInvoice).getEInvoiceStatus(workflowRunId);
          return {
            content: [
              getContent(
                `E-invoice status:\n` +
                `  WorkflowRunId: ${workflowRunId}\n` +
                `  Status: ${result.status}\n` +
                `  Step: ${result.step}\n` +
                (result.ackId ? `  AckId: ${result.ackId}\n` : "") +
                (result.xmlUrl ? `  XML URL: ${result.xmlUrl}\n` : "") +
                (result.pdfA3Url ? `  PDF/A-3 URL: ${result.pdfA3Url}\n` : ""),
              ),
            ],
            structuredContent: result as unknown as Record<string, unknown>,
          };
        } catch (err: unknown) {
          if (isNotFoundError(err)) {
            // HONEST unavailable — the /v1/einvoice/status endpoint is genuinely
            // absent. Do NOT fabricate a "succeeded" status + fake XML URL.
            return unavailableResult({
              tool: "get_einvoice_status",
              plannedEndpoint,
              what: "E-invoice dispatch status polling",
            });
          }
          throw err;
        }
      }),
  );

  // -- validate_einvoice_xml --

  server.registerTool(
    "validate_einvoice_xml",
    {
      title: "Validate E-Invoice XML",
      description:
        "NOT DEPLOYED: the public API has no e-invoice XML validation route and this server validates nothing locally, so this tool returns no verdict. Planned behaviour follows. " +
        "Validate an e-invoice XML document against the specified format's schema and schematron rules. " +
        "Returns a list of errors with severity, XPath location, message, and rule ID. " +
        "Runs KOSIT validator (XRechnung), Mustang (EN16931), XSD, or Schematron depending on format. " +
        "\n\n" +
        "Use before dispatch to catch errors early without incurring network transmission costs. " +
        "A valid=true response means the document passes all schema + business rule checks. " +
        "\n\n" +
        "If the validation backend is not deployed for this workspace, returns an honest 'unavailable' response — never a fabricated valid=true. " +
        "/ Valida un documento XML de factura electronica contra el esquema y reglas schematron del formato especificado.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        xml: z.string().describe("Raw XML string of the e-invoice document to validate / Contenido XML de la factura electronica"),
        format: eInvoiceFormatSchema.describe(
          "Format to validate against. Determines which validator and ruleset to apply. " +
          "/ Formato a validar. Determina el validador y conjunto de reglas a aplicar.",
        ),
      },
      outputSchema: validateEInvoiceOutput,
    },
    async ({ xml, format }) =>
      withToolLogging("validate_einvoice_xml", async () => {
        const plannedEndpoint = "/v1/einvoice/validate";
        try {
          const result = await (_client as IFrihetClientWithEInvoice).validateEInvoiceXml({ xml, format });
          return {
            content: [
              getContent(
                `E-invoice validation result:\n` +
                `  Format: ${format}\n` +
                `  Valid: ${result.valid}\n` +
                `  Errors: ${result.errors.length}\n` +
                `  Validator: ${result.validator}\n` +
                `  Duration: ${result.durationMs}ms`,
              ),
            ],
            structuredContent: result as unknown as Record<string, unknown>,
          };
        } catch (err: unknown) {
          if (isNotFoundError(err)) {
            // HONEST unavailable — the /v1/einvoice/validate endpoint is
            // genuinely absent. Do NOT fabricate valid=true (a fabricated
            // "passes validation" is the most dangerous stub of all: an agent
            // would dispatch an unvalidated invoice believing it is compliant).
            return unavailableResult({
              tool: "validate_einvoice_xml",
              plannedEndpoint,
              what: "E-invoice XML validation",
            });
          }
          throw err;
        }
      }),
  );

  // -- export_datev --

  server.registerTool(
    "export_datev",
    {
      title: "Export DATEV",
      description:
        "NOT DEPLOYED: the public API has no DATEV export route, so this tool returns no file. Planned behaviour follows. " +
        "Export accounting data in DATEV EXTF format for import into DATEV Kanzlei-Rechnungswesen or compatible systems. " +
        "Returns a signed download URL valid for 24 hours. " +
        "\n\n" +
        "Supported EXTF formats:\n" +
        "  • extf-buchungsstapel — Journal entries (Buchungsstapel) — most common, use for P&L/tax\n" +
        "  • extf-debitoren — Accounts receivable master data (Debitoren-/Kreditorenstamm AR)\n" +
        "  • extf-kreditoren — Accounts payable master data (Debitoren-/Kreditorenstamm AP)\n" +
        "\n" +
        "Output encoding is always CP1252 per DATEV EXTF specification. " +
        "Date range: both periodStart and periodEnd must be ISO 8601 dates (YYYY-MM-DD). " +
        "\n\n" +
        "If the DATEV export backend is not deployed for this workspace, returns an honest 'unavailable' response — never a fabricated file URL. " +
        "/ Exporta datos contables en formato DATEV EXTF para importacion en DATEV o sistemas compatibles.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        periodStart: z.string().describe(
          "Start of the export period (ISO 8601 YYYY-MM-DD). Inclusive. " +
          "/ Inicio del periodo de exportacion (YYYY-MM-DD). Inclusivo.",
        ),
        periodEnd: z.string().describe(
          "End of the export period (ISO 8601 YYYY-MM-DD). Inclusive. " +
          "/ Fin del periodo de exportacion (YYYY-MM-DD). Inclusivo.",
        ),
        format: z.enum(["extf-buchungsstapel", "extf-debitoren", "extf-kreditoren"]).describe(
          "DATEV EXTF export format: extf-buchungsstapel (journal entries), " +
          "extf-debitoren (AR master), extf-kreditoren (AP master) / Formato EXTF de DATEV.",
        ),
      },
      outputSchema: exportDatevOutput,
    },
    async ({ periodStart, periodEnd, format }) =>
      withToolLogging("export_datev", async () => {
        const plannedEndpoint = "/v1/einvoice/export-datev";
        try {
          const result = await (_client as IFrihetClientWithEInvoice).exportDatev({ periodStart, periodEnd, format });
          return {
            content: [
              getContent(
                `DATEV export ready:\n` +
                `  Format: ${format}\n` +
                `  Period: ${periodStart} → ${periodEnd}\n` +
                `  Filename: ${result.filename}\n` +
                `  Rows: ${result.rowCount}\n` +
                `  Encoding: ${result.encoding}\n` +
                `  Download URL: ${result.fileUrl}`,
              ),
            ],
            structuredContent: result as unknown as Record<string, unknown>,
          };
        } catch (err: unknown) {
          if (isNotFoundError(err)) {
            // HONEST unavailable — the /v1/einvoice/export-datev endpoint is
            // genuinely absent. Do NOT fabricate a fileUrl pointing at a stub
            // path with rowCount=0 (an agent would hand a broken/empty link to
            // an accountant).
            return unavailableResult({
              tool: "export_datev",
              plannedEndpoint,
              what: "DATEV EXTF export",
            });
          }
          throw err;
        }
      }),
  );

  // -- einvoice_export --

  server.registerTool(
    "einvoice_export",
    {
      title: "Export E-Invoice XML",
      description:
        "Export an invoice as inline e-invoicing XML in a specific format. " +
        "Supports Facturae (ES B2G), XRechnung-CII (DE), XRechnung-UBL (DE), " +
        "Factur-X EN16931 (FR), FatturaPA (IT), PEPPOL-BIS-3 (EU network), FA-2-KSeF (PL), UBL and CII (generic). " +
        "Factur-X Extended, Basic and Minimum are not exposed by this endpoint and are refused rather than collapsed to a different profile. " +
        "For Facturae, set signed=true to get XAdES-enveloped XML for FACe/AEAT submission. " +
        "Peppol XML requires explicit senderParticipantId and receiverParticipantId plus a buyer reference or purchase order, which ERP may resolve from stored data. " +
        "This prepares XML only; it does not issue the invoice or send/deliver it over Peppol. " +
        "Returns the generated XML inline with its MIME type and filename. " +
        "Unlike JSON tool outputs, the returned e-invoice XML payload retains legally required seller/buyer tax IDs and IBANs unredacted. " +
        "\n\n" +
        "/ Exporta una factura como XML de facturacion electronica en el formato especificado. " +
        "Para Facturae con signed=true devuelve XML firmado XAdES para envio a FACe/AEAT. " +
        "Peppol requiere los identificadores explícitos del emisor y del receptor, y una referencia del comprador o un pedido que también pueden constar en el ERP. Solo prepara XML; no emite ni envía la factura. " +
        "A diferencia de las respuestas JSON, el XML devuelto conserva sin redaccion los identificadores fiscales e IBAN legalmente obligatorios.",
      // Conservative static classification: signed=true exercises a workspace
      // signing certificate, so the tool cannot truthfully be advertised as a
      // read-only operation even though unsigned generation is side-effect free.
      annotations: UPDATE_ANNOTATIONS,
      inputSchema: {
        invoiceId: z.string().describe("Frihet invoice ID to export / ID de la factura a exportar"),
        format: eInvoiceExportFormatSchema.describe(
          "E-invoice format. Choose based on recipient country: " +
          "ES B2G→facturae, DE→xrechnung-cii/ubl, FR→facturx-en16931, IT→fatturapa, PL→fa-2-ksef, EU PEPPOL→peppol-bis-3, " +
          "generic→ubl or cii / Formato de factura electronica.",
        ),
        signed: z.boolean().optional().describe(
          "If true, returns XAdES-enveloped signed XML (Facturae only). Requires workspace signing certificate configured. " +
          "/ Si true, devuelve XML firmado XAdES (solo Facturae). Requiere certificado de firma configurado.",
        ),
        senderParticipantId: z.string().trim().max(256).optional().describe(
          "Explicit sender Peppol participant ID; never inferred from tax ID or country. / Identificador Peppol explícito del emisor, sin inferencias.",
        ),
        receiverParticipantId: z.string().trim().max(256).optional().describe(
          "Explicit receiver Peppol participant ID; never inferred from tax ID or country. / Identificador Peppol explícito del receptor, sin inferencias.",
        ),
        buyerReference: z.string().trim().max(256).optional().describe(
          "Buyer reference; ERP may use a valid stored recipient reference or invoice purchase order when omitted. / Referencia del comprador; ERP admite referencia o pedido guardados.",
        ),
        purchaseOrderReference: z.string().trim().max(256).optional().describe(
          "Purchase-order reference; may satisfy Peppol reference requirements instead of buyerReference. / Referencia de pedido, alternativa a buyerReference.",
        ),
      },
      outputSchema: einvoiceExportOutput,
    },
    async ({
      invoiceId,
      format,
      signed,
      senderParticipantId,
      receiverParticipantId,
      buyerReference,
      purchaseOrderReference,
    }) => {
      // Set for a 404: the error is rethrown so the wrapper logs and counts the call as failed,
      // and this fixed answer replaces the shared one.
      let fixedAnswer: ReturnType<typeof notFoundResult> | undefined;
      const answer = await withToolLogging("einvoice_export", async () => {
        try {
          const result = await _client.exportEInvoice({
            invoiceId,
            format,
            signed,
            senderParticipantId,
            receiverParticipantId,
            buyerReference,
            purchaseOrderReference,
          });
          return {
            content: [
              getContent(
                `E-invoice export ready:\n` +
                `  Invoice: ${invoiceId}\n` +
                `  Format: ${format}\n` +
                `  Signed: ${signed ?? false}\n` +
                `  Filename: ${result.filename}\n` +
                `  Content-Type: ${result.contentType}\n` +
                `  XML: returned inline (${result.xml.length} characters)`,
              ),
            ],
            structuredContent: result as unknown as Record<string, unknown>,
          };
        } catch (err: unknown) {
          if (isNotFoundError(err)) {
            fixedAnswer = notFoundResult(
              "the API did not find this invoice, so this call exported nothing. Check the id.",
              "La API no ha encontrado esta factura, así que esta llamada no ha exportado nada. Revisa el id.",
            );
          }
          throw err;
        }
      });
      return fixedAnswer ?? answer;
    },
  );

  // -- face_submit --

  server.registerTool(
    "face_submit",
    {
      title: "Submit to FACe (Spain B2G)",
      description:
        "Requires confirm=true as a local client/agent interlock before submitting a Facturae invoice to Spain's FACe B2G portal. " +
        "This flag is not server-verifiable human attestation and is never forwarded to the API. " +
        "The invoice must have a recipient with DIR3 administrative unit codes (órgano gestor, unidad tramitadora, oficina contable). " +
        "Returns a submission reference (registro) that can be used with face_status to poll the portal. " +
        "\n\n" +
        "Modes:\n" +
        "  • mock — local simulation only, no network call (safe for dev/test)\n" +
        "  • sandbox — FACe pre-production endpoint (requires sandbox credentials)\n" +
        "  • production — live FACe SOAP endpoint (default)\n" +
        "\n" +
        "/ Envía una factura Facturae al portal FACe del Estado español. " +
        "Requiere códigos DIR3 en el destinatario (órgano gestor, unidad tramitadora, oficina contable). " +
        "Devuelve el número de registro para consulta de estado con face_status.",
      annotations: CREATE_ANNOTATIONS,
      inputSchema: {
        invoiceId: z.string().describe("Frihet invoice ID to submit / ID de la factura a enviar a FACe"),
        mode: z.enum(["mock", "sandbox", "production"]).optional().describe(
          "Submission mode: mock (local sim), sandbox (FACe pre-prod), production (live). Default: production. " +
          "/ Modo de envío: mock (simulación local), sandbox (pre-producción FACe), production (real). Por defecto: production.",
        ),
        confirm: z.boolean().describe(
          "Must be true to pass the local submission interlock in every mode, including mock and sandbox. " +
          "This is not actor/resource/payload/expiry-bound attestation. / Debe ser true para superar el interlock local en todos los modos.",
        ),
      },
      outputSchema: faceSubmitOutput,
    },
    async ({ invoiceId, mode, confirm }) => {
      // Set for a local refusal or a 404: an error is thrown so the wrapper logs and counts the call as
      // failed, and this fixed answer replaces the shared one.
      let fixedAnswer: ReturnType<typeof refusedResult> | undefined;
      const answer = await withToolLogging("face_submit", async () => {
        if (!confirm) {
          fixedAnswer = {
            content: [{
              type: "text" as const,
              text:
                "Error: face_submit requires confirm=true before any FACe submission or simulation. " +
                "It is a local client/agent interlock, not server-verifiable human attestation. " +
                "/ Se requiere confirm=true antes de cualquier envío o simulación FACe.",
            }],
            isError: true,
          };
          throw new FrihetApiError(400, "confirmation_required", "face_submit refused locally: confirm=true was not given; no request was sent.");
        }
        const resolvedMode = mode ?? "production";
        try {
          const response = await _client.faceSubmit({ invoiceId, mode: resolvedMode });
          const receipt = faceSubmitOutput.safeParse(response);
          if (!receipt.success || !receipt.data.numeroRegistro.trim()) {
            return {
              isError: true,
              _meta: { "io.frihet/operationOutcomeUnknown": true },
              content: [getContent("FACe returned an incomplete receipt. The submission outcome is unknown. Use face_status to verify the existing record or contact support; do not send the invoice again based on this response.")],
            };
          }
          const result = receipt.data;
          return {
            content: [
              mutateContent(
                (result._demo === true
                  ? `Simulated FACe receipt — no real submission was made.\n`
                  : result.idempotent === true
                    ? `Existing FACe receipt — original mode: ${typeof result.mode === "string" ? result.mode : "unknown"}.\n`
                    : `FACe receipt — requested mode: ${resolvedMode}${resolvedMode === "sandbox" ? " (pre-production)" : resolvedMode === "mock" ? " (simulation requested)" : ""}.\n`) +
                (result._demo === true ? "" :
                  `  Effective mode: ${typeof result.mode === "string" ? result.mode : "unknown"}; this receipt alone is not proof of a live portal submission.\n`) +
                `  Invoice: ${invoiceId}\n` +
                `  Registro: ${result.numeroRegistro}\n` +
                `  Status: ${result.status}\n` +
                `  Result code: ${result.codigo}\n` +
                `  Description: ${result.descripcion}\n` +
                (result.idempotent === true ? `  Existing receipt returned; no new submission.\n` : "") +
                `\n` +
                `Use face_status with invoiceId to consult the recorded state; verify the original environment separately.`,
              ),
            ],
            structuredContent: { ...result, registroFACe: result.numeroRegistro },
          };
        } catch (err: unknown) {
          if (isNotFoundError(err)) {
            fixedAnswer = notFoundResult(
              "the API did not find this invoice, so this call sent nothing to FACe. Check the id.",
              "La API no ha encontrado esta factura, así que esta llamada no ha enviado nada a FACe. Revisa el id.",
            );
          }
          throw err;
        }
      });
      return fixedAnswer ?? answer;
    },
  );

  // -- face_status --

  server.registerTool(
    "face_status",
    {
      title: "Get FACe Submission Status",
      description:
        "Poll the status of a FACe (Spain B2G) invoice submission. " +
        "Returns the current FACe portal state code, description, and the registro number. " +
        "\n\n" +
        "Common FACe status codes:\n" +
        "  • 1200 — Registrada / Registered (submission received)\n" +
        "  • 1300 — En proceso de contabilización / In accounting (being processed)\n" +
        "  • 1400 — Contabilizada / Accounted (approved, awaiting payment)\n" +
        "  • 2400 — Anulada / Cancelled\n" +
        "  • 3100 — Rechazada / Rejected (check rejectionReason)\n" +
        "\n" +
        "/ Consulta el estado de un envío a FACe. Devuelve el código de estado, descripción y número de registro.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        invoiceId: z.string().describe("Frihet invoice ID (same as used in face_submit) / ID de la factura"),
      },
      outputSchema: faceStatusOutput,
    },
    async ({ invoiceId }) => {
      // Set for a 404: the error is rethrown so the wrapper logs and counts the call as failed,
      // and this fixed answer replaces the shared one.
      let fixedAnswer: ReturnType<typeof notFoundResult> | undefined;
      const answer = await withToolLogging("face_status", async () => {
        try {
          const response = await _client.faceStatus({ invoiceId });
          const receipt = faceStatusOutput.safeParse(response);
          if (!receipt.success || !receipt.data.numeroRegistro.trim()) {
            return {
              isError: true,
              _meta: { "io.frihet/operationOutcomeUnknown": true },
              content: [getContent("FACe returned an incomplete status receipt. The current status is unknown. Verify the existing record with support; do not send the invoice again based on this response.")],
            };
          }
          const result = receipt.data;
          return {
            content: [
              getContent(
                (result._demo === true ? `Simulated FACe status — no real submission was made.\n` : `FACe recorded state only — mode: ${typeof result.mode === "string" ? result.mode : "unknown"}; no live portal attribution.\n`) +
                `  Invoice: ${invoiceId}\n` +
                `  Registro: ${result.numeroRegistro}\n` +
                `  Processing status: ${result.estadoTramitacion ?? "unknown"}\n` +
                `  Status code: ${result.codigo ?? "unknown"}\n` +
                `  Description: ${result.descripcion ?? "not provided"}\n` +
                (result.motivo ? `  Rejection reason: ${result.motivo}\n` : ""),
              ),
            ],
            structuredContent: {
              ...result,
              registroFACe: result.numeroRegistro,
              statusCode: result.estadoTramitacion,
              statusDescription: result.descripcion,
              rejectionReason: result.motivo,
            },
          };
        } catch (err: unknown) {
          if (isNotFoundError(err)) {
            fixedAnswer = notFoundResult(
              "the API did not find a FACe submission that it can read for this invoice. Usually none is stored, or the id is wrong. This does not prove that nothing was sent.",
              "La API no ha encontrado un envío a FACe de esta factura que pueda leer. Lo habitual es que no haya ninguno guardado o que el id sea incorrecto. Esto no prueba que no se envió nada.",
            );
          }
          throw err;
        }
      });
      return fixedAnswer ?? answer;
    },
  );

  // -- ticketbai_submit --

  server.registerTool(
    "ticketbai_submit",
    {
      title: "Submit TicketBAI (Basque Country)",
      description:
        "Requires confirm=true, a local interlock that is never forwarded to the API, before submitting an invoice to TicketBAI. " +
        "The invoice goes to the TicketBAI service of the Hacienda Foral of the workspace's fiscal address (Bizkaia BATUZ/LROE, Gipuzkoa, Araba), " +
        "in the environment (test or production) stored in the workspace's TicketBAI integration; this tool cannot choose it, and sandbox=true is refused. " +
        "Frihet's settings cannot create that integration, and without one, nothing reaches the Hacienda: the API refuses the call, " +
        "or returns the stored answer of an invoice it had accepted. " +
        "When the Hacienda accepts, returns the TBAI identifier, CSV and QR code URL, but not which environment answered: " +
        "never report it as a tax filing or print the QR on an invoice unless a person confirms the environment is production. " +
        "\n\n" +
        "/ Requiere confirm=true, un bloqueo local que nunca se envía a la API. " +
        "Envía la factura al servicio TicketBAI de la Hacienda Foral de la dirección fiscal del espacio (Bizkaia BATUZ/LROE, Gipuzkoa, Álava), " +
        "en el entorno (pruebas o producción) guardado en su integración TicketBAI; esta herramienta no puede elegirlo y sandbox=true se rechaza. " +
        "Los ajustes de Frihet no pueden crear esa integración, y sin ella, no se envía nada: la API rechaza la llamada " +
        "o devuelve la respuesta guardada de una factura ya aceptada. " +
        "Si la Hacienda acepta, devuelve identificador TBAI, CSV y URL del código QR, sin decir qué entorno respondió: " +
        "no lo presentes como una presentación fiscal y no imprimas el QR en una factura salvo que alguien confirme que el entorno es producción.",
      annotations: CREATE_ANNOTATIONS,
      inputSchema: {
        invoiceId: z.string().describe("Frihet invoice ID to submit / ID de la factura a enviar"),
        sandbox: z.boolean().optional().describe(
          "Not supported: true is refused before any request, because the API uses the environment set in the workspace. Omit it. " +
          "/ No disponible: true se rechaza sin enviar nada, porque la API usa el entorno configurado en el espacio de trabajo. Omítelo.",
        ),
        confirm: z.boolean().describe(
          "Must be true to pass the local submission interlock, whatever the environment of the workspace. " +
          "This is not actor/resource/payload/expiry-bound attestation. / Debe ser true para superar el interlock local.",
        ),
      },
      outputSchema: ticketbaiSubmitOutput,
    },
    async ({ invoiceId, sandbox, confirm }) => {
      // Set for a local refusal, a 404, an outcome-unknown answer or a 422: an error is thrown so the wrapper
      // logs and counts the call as failed, like any other API error, and this fixed answer replaces the shared one.
      let fixedAnswer: ReturnType<typeof refusedResult> | undefined;
      const answer = await withToolLogging("ticketbai_submit", async () => {
        if (!confirm) {
          fixedAnswer = {
            content: [{
              type: "text" as const,
              text:
                "Error: ticketbai_submit requires confirm=true before any TicketBAI submission. " +
                "It is a local client/agent interlock, not server-verifiable human attestation. " +
                "/ Se requiere confirm=true antes de cualquier envío TicketBAI.",
            }],
            isError: true,
          };
          throw new FrihetApiError(400, "confirmation_required", "ticketbai_submit refused locally: confirm=true was not given; no request was sent.");
        }
        // The client never sends the flag, so the API uses the environment stored in the workspace's
        // TicketBAI integration: a "test" would go to the tax office of a workspace set to production.
        if (sandbox === true) {
          fixedAnswer = {
            content: [{
              type: "text" as const,
              text:
                "Error: ticketbai_submit cannot choose the test environment. The API uses the one set in the workspace, " +
                "so this submission could be a real one. No request was sent. Ask a person which environment that is, " +
                "and repeat without 'sandbox' only if the invoice must be sent there. / " +
                "Error: ticketbai_submit no puede elegir el entorno de pruebas. La API usa el configurado en el espacio de trabajo, " +
                "así que este envío podría ser real. No se envió ninguna petición. Pregunta a una persona cuál es ese entorno " +
                "y repite sin 'sandbox' solo si la factura debe enviarse ahí.",
            }],
            isError: true,
          };
          throw new FrihetApiError(400, "sandbox_not_supported", "ticketbai_submit refused locally: sandbox=true cannot be honoured; no request was sent.");
        }
        try {
          const result = await _client.ticketbaiSubmit({ invoiceId });
          return {
            content: [
              mutateContent(
                demoLine(result) +
                (result.idempotent === true
                  ? `TicketBAI had already accepted this invoice. Nothing was sent again:\n`
                  : `TicketBAI submission ${result.accepted === true ? "accepted" : "answered, not accepted"}:\n`) +
                `  Invoice: ${invoiceId}\n` +
                `  TBAI ID: ${result.tbaiIdentifier || "N/A"}\n` +
                `  CSV: ${result.csv || "N/A"}\n` +
                `  QR URL: ${result.qrUrl || "N/A"}\n` +
                (result.idempotent === true
                  ? `  Environment: the one of that earlier submission, which this answer does not say\n\n`
                  : `  Environment: the one set in the workspace, which this answer does not say\n\n`) +
                `ticketbai_status reads the stored submission.`,
              ),
            ],
            structuredContent: result as unknown as Record<string, unknown>,
          };
        } catch (err: unknown) {
          if (isNotFoundError(err)) {
            fixedAnswer = notFoundResult(
              "the API did not find this invoice, so this call sent nothing to TicketBAI. Check the id.",
              "La API no ha encontrado esta factura, así que esta llamada no ha enviado nada a TicketBAI. Revisa el id.",
            );
            throw err;
          }
          // Outcome unknown (any 5xx including a 501, network, timeouts, a request still in progress): the shared text says
          // "Read the current record before deciding whether to retry", but after a failed submission there
          // is no record (ticketbai_status answers 404) while the Hacienda Foral may have registered the
          // invoice. Fixed text, nothing from the body.
          const apiErr = err as { statusCode?: unknown; errorCode?: unknown } | null;
          if (apiErr && isOutcomeUnknown(apiErr.statusCode, String(apiErr.errorCode ?? ""))) {
            fixedAnswer = refusedResult(
              "the outcome of this TicketBAI submission is unknown: Frihet could not confirm whether it completed, " +
                "and the Hacienda Foral may have registered the invoice; ticketbai_status may show nothing even then. " +
                "Do not report the invoice as filed or as not sent, and do not submit it again until a person has confirmed with the " +
                "Hacienda Foral whether this invoice is registered.",
              "no se sabe cómo terminó este envío TicketBAI: Frihet no pudo confirmar si se completó. " +
                "La Hacienda Foral puede haber registrado la factura, y ticketbai_status puede no mostrar nada aunque sea así. " +
                "No presentes la factura como presentada ni como no enviada, y no la envíes de nuevo hasta que una persona haya confirmado " +
                "con la Hacienda Foral si esta factura está registrada.",
            );
            throw err;
          }
          // The API answers this route with 422 in several cases: some send nothing (no integration or
          // certificate, an incomplete record of the previous invoice of the chain), one is a rejection by
          // the Hacienda Foral, and one is a provincial service that did not answer after retries, where the
          // invoice may be registered although nothing was stored. The answer does not say which, and this
          // code does not read the body to guess: every such 422 gets one fixed text that asks a person to
          // confirm with the Hacienda Foral before submitting again. The shared text ("Semantic validation
          // failed") reads as "nothing happened". Nothing from the body is forwarded, as the shared handler
          // does not forward it for a 422 either. A 422 with an outcome-unknown code got the answer above.
          if (apiErr?.statusCode === 422) {
            fixedAnswer = refusedResult(
              "the API refused this TicketBAI submission (HTTP 422) and this answer does not say why. " +
                "It can mean, among other causes, that the workspace has no TicketBAI integration or that the record of the previous invoice " +
                "in the chain is incomplete, and then nothing was sent; that the Hacienda Foral received the invoice and rejected it; " +
                "or that the Hacienda Foral could not be reached or did not answer, and then it may have registered the invoice although " +
                "Frihet stored nothing. None of these is stored, so ticketbai_status will not show it. " +
                "Do not report the invoice as filed or as not sent, and do not submit it again until a person has confirmed with the " +
                "Hacienda Foral whether this invoice is registered and has checked the workspace's TicketBAI setup and the invoice.",
              "la API rechazó este envío TicketBAI (HTTP 422) y esta respuesta no dice por qué. " +
                "Puede significar, entre otras causas, que el espacio no tenga integración TicketBAI o que el registro de la factura anterior " +
                "de la cadena esté incompleto, y entonces no se envió nada; que la Hacienda Foral recibiera la factura y la rechazara; " +
                "o que no se pudiera contactar con la Hacienda Foral o no respondiera, y entonces puede haber registrado la factura aunque " +
                "Frihet no guardó nada. Nada de esto se guarda, así que ticketbai_status no lo mostrará. " +
                "No presentes la factura como presentada ni como no enviada, y no la envíes de nuevo hasta que una persona haya confirmado " +
                "con la Hacienda Foral si esta factura está registrada y haya revisado la configuración TicketBAI del espacio y la factura.",
            );
          }
          throw err;
        }
      });
      return fixedAnswer ?? answer;
    },
  );

  // -- ticketbai_status --

  server.registerTool(
    "ticketbai_status",
    {
      title: "Get TicketBAI Submission Status",
      description:
        "Read Frihet's internal record of the accepted TicketBAI submission of an invoice: estado (the status value), accepted, TBAI identifier, " +
        "CSV, QR URL, submittedAt and errors (each error stored with the record). It does not ask the Hacienda Foral, and the record does not say whether the submission " +
        "went to the test or the production environment. A rejected or interrupted submission is not stored. " +
        "/ Lee el registro guardado del envío TicketBAI aceptado de una factura: estado, accepted, identificador TBAI, CSV, URL del QR, " +
        "submittedAt y errors. No consulta a la Hacienda Foral, y el registro no indica el entorno (pruebas o real) del envío. " +
        "Un envío rechazado o interrumpido no se guarda.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        invoiceId: z.string().describe("Frihet invoice ID (same as used in ticketbai_submit) / ID de la factura"),
      },
      outputSchema: ticketbaiStatusOutput,
    },
    async ({ invoiceId }) => {
      // Set for a 404: the error is rethrown so the wrapper logs and counts the call as failed,
      // and this fixed answer replaces the shared one.
      let fixedAnswer: ReturnType<typeof notFoundResult> | undefined;
      const answer = await withToolLogging("ticketbai_status", async () => {
        try {
          const result = await _client.ticketbaiStatus({ invoiceId });
          return {
            content: [
              getContent(
                demoLine(result) +
                `TicketBAI status:\n` +
                `  Invoice: ${invoiceId}\n` +
                `  Status: ${result.estado || "N/A"}\n` +
                `  Accepted: ${result.accepted === true ? "yes" : "no"}\n` +
                `  TBAI ID: ${result.tbaiIdentifier || "N/A"}\n` +
                `  CSV: ${result.csv || "N/A"}\n` +
                `  QR URL: ${result.qrUrl || "N/A"}\n` +
                `  Submitted at: ${result.submittedAt || "N/A"}\n` +
                (result.errors?.length ? `  Errors: ${result.errors.join("; ")}\n` : ""),
              ),
            ],
            structuredContent: result as unknown as Record<string, unknown>,
          };
        } catch (err: unknown) {
          if (isNotFoundError(err)) {
            fixedAnswer = notFoundResult(
              "no accepted TicketBAI submission is stored for this invoice, or the id is wrong. " +
                "A rejected or interrupted submission is not stored, so this does not prove that nothing was sent.",
              "No hay ningún envío TicketBAI aceptado guardado para esta factura, o el id es incorrecto. " +
                "Uno rechazado o interrumpido no se guarda, así que esto no prueba que no se envió nada.",
            );
          }
          throw err;
        }
      });
      return fixedAnswer ?? answer;
    },
  );

  // -- ksef_submit --
  // UNAVAILABLE — depends on a public api.frihet.io/v1/invoices/:id/ksef/submit endpoint,
  // which is not exposed. The KSeF transport is infra-ready on the Frihet backend (submitKsef CF,
  // builder, encryption); production is gated on live KSeF cert issuance.
  // The handler returns unavailableResult() in every mode and never calls the client; wiring it
  // means replacing that block with client.kSeFSubmit().

  server.registerTool(
    "ksef_submit",
    {
      title: "Submit to KSeF (Poland)",
      description:
        "NOT DEPLOYED: KSeF (Poland) submission has no live endpoint on the Frihet backend, " +
        "so this tool never calls the API. " +
        "Every call, in every mode, returns an error labelled unavailable, with guidance. " +
        "Not available, described for reference: submit an invoice to the Polish KSeF (Krajowy System e-Faktur) national e-invoicing system. " +
        "Poland requires e-invoicing for B2B transactions (mandatory phase rolling out 2025). " +
        "\n\n" +
        "Accepted `mode` values (none of them runs today; each returns the same unavailable error):\n" +
        "  • mock — local simulation\n" +
        "  • sandbox — KSeF test environment (demo.ksef.mf.gov.pl)\n" +
        "  • production — live KSeF endpoint (ksef.mf.gov.pl)\n" +
        "\n\n" +
        "NOTE: The KSeF transport is infra-ready on the Frihet backend but is not exposed as a public endpoint (production gated on KSeF cert issuance). " +
        "/ NO DESPLEGADO: el envío a KSeF (Polonia) no tiene endpoint público en el backend de Frihet, " +
        "así que esta herramienta nunca llama a la API. Todas las llamadas, en cualquier modo, devuelven " +
        "un error marcado como no disponible, con instrucciones. " +
        "NOTA: el transporte KSeF está infra-ready en el backend de Frihet, pero no está expuesto como endpoint público (producción pendiente del certificado KSeF).",
      annotations: CREATE_ANNOTATIONS,
      inputSchema: {
        invoiceId: z.string().describe("Frihet invoice ID to submit to KSeF / ID de la factura a enviar a KSeF"),
        mode: z.enum(["mock", "sandbox", "production"]).optional().describe(
          "Submission mode: mock (local sim), sandbox (KSeF test), production (live KSeF). Default: production. " +
          "/ Modo de envío: mock (simulación), sandbox (test KSeF), production (KSeF real).",
        ),
      },
      outputSchema: kSeFSubmitOutput,
    },
    async ({ invoiceId, mode }) =>
      withToolLogging("ksef_submit", async () => {
        // HONEST unavailable: the public KSeF submit endpoint is not exposed
        // (transport is infra-ready on the Frihet backend; production gated on KSeF cert).
        // Returns isError:true + _unavailable so an AI agent treats this as a
        // failure, NOT as a (successful) tool result it can act on. When the endpoint
        // goes live (api.frihet.io/v1/invoices/:id/ksef/submit), replace this
        // block with: await _client.kSeFSubmit({ invoiceId, mode })
        const resolvedMode = mode ?? "production";
        const result = unavailableResult({
          tool: "ksef_submit",
          plannedEndpoint: `/v1/invoices/${invoiceId}/ksef/submit`,
          what: "KSeF (Poland) submission",
          workaround:
            "It will activate once the KSeF submit endpoint is exposed (transport is infra-ready on the Frihet backend; production gated on cert). " +
            "In the meantime, use einvoice_export with format='ubl' + manual KSeF portal " +
            "upload at ksef.mf.gov.pl.",
        });
        // Preserve the forward-compat marker + echo the request for callers/tests.
        result.structuredContent._notImplemented = true;
        result.structuredContent.invoiceId = invoiceId;
        result.structuredContent.mode = resolvedMode;
        return result;
      }),
  );
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                             */
/* ------------------------------------------------------------------ */

/**
 * Returns true ONLY for a 404. Each tool says what its 404 means: the API has no such
 * route, or it did not find the record.
 *
 * COMPLIANCE INVARIANT: it MUST stay strict on 404. Any other status (401/403, 422, 5xx)
 * or a network error returns false, so the caller re-throws and the failure surfaces as
 * a tool error.
 *
 * Detects both FrihetApiError shape (statusCode) and generic HTTP errors (status).
 */
function isNotFoundError(err: unknown): boolean {
  if (err && typeof err === "object") {
    const e = err as Record<string, unknown>;
    if (e["statusCode"] === 404) return true;
    if (e["status"] === 404) return true;
  }
  return false;
}

/**
 * Extended client interface for e-invoice operations.
 * Tools call these methods; FrihetClient implements them.
 * Falls back to 404-stub if method is missing (older client version).
 */
interface IFrihetClientWithEInvoice extends IFrihetClient {
  sendEInvoice(params: {
    invoiceId: string;
    format: string;
    dispatchMode: string;
  }): Promise<{ workflowRunId: string; status: "queued"; estimatedCompletionSec: number }>;

  getEInvoiceStatus(workflowRunId: string): Promise<{
    status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
    step: string;
    error?: string;
    ackId?: string;
    pdfA3Url?: string;
    xmlUrl?: string;
  }>;

  validateEInvoiceXml(params: {
    xml: string;
    format: string;
  }): Promise<{
    valid: boolean;
    errors: Array<{ severity: string; location: string; message: string; rule: string }>;
    validator: "kosit" | "mustang" | "xsd" | "schematron";
    durationMs: number;
  }>;

  exportDatev(params: {
    periodStart: string;
    periodEnd: string;
    format: string;
  }): Promise<{
    fileUrl: string;
    filename: string;
    rowCount: number;
    fiscalPeriod: string;
    encoding: "cp1252";
  }>;
}

