/**
 * Gestoria (accountant) tools for the Frihet MCP server (5 tools).
 *
 * Tools:
 *   1. gestoria_message_send          — send a message in a contextual thread
 *   2. gestoria_messages_list         — list messages in a thread (paged backwards)
 *   3. gestoria_template_create       — create a document request template
 *   4. gestoria_template_bulk_send    — bulk send template to N client workspaces
 *   5. gestoria_aging_consolidated    — cross-client AR aging report
 *
 * REST surface: /v1/gestoria/*
 *
 * Backend status: capability truth (src/capability-truth.ts) labels
 * gestoria_template_create and gestoria_aging_consolidated runtime_checked,
 * and gestoria_message_send, gestoria_messages_list and
 * gestoria_template_bulk_send deferred.
 *
 * The MCP layer talks REST (`api.frihet.io/v1/gestoria/*`). The API answers
 * HTTP 501 to the message and bulk-send routes, and their tools say so. The
 * aging tool follows the published contract of POST /v1/gestoria/aging
 * (public issue #440): 1 to 200 workspaceIds in, the per-currency report out,
 * tested in gestoria-aging-contract.test.ts. An HTTP 404 from any of these routes goes
 * through withBackendGuard: an explicit error that infers neither missing data
 * nor a deployment.
 *
 * App Check: mcp.frihet.io worker is App Check enforced. Region: callables
 * auto-resolve eu-west1 via existing client routing.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import type { IFrihetClient } from "../client-interface.js";
import {
  withToolLogging,
  formatRecord,
  listContent,
  getContent,
  mutateContent,
  ERROR_CONTENT_ANNOTATIONS,
  READ_ONLY_ANNOTATIONS,
  CREATE_ANNOTATIONS,
  gestoriaMessageItemOutput,
  gestoriaMessageSendResultOutput,
  gestoriaTemplateCreateResultOutput,
  gestoriaBulkSendResultOutput,
  gestoriaAgingConsolidatedOutput,
} from "./shared.js";
import { withBackendGuard } from "./backend-availability.js";

const PARENT_TYPE = z
  .enum(["documentRequest", "filingItem", "obligation"])
  .describe(
    "Thread parent kind / Tipo de hilo: documentRequest (solicitud de documento), filingItem (presentacion fiscal), obligation (obligacion fiscal)",
  );

const TEMPLATE_VARIABLE = z.object({
  key: z.string().describe("Variable placeholder key, e.g. 'quarter' / Clave variable, p.ej. 'trimestre'"),
  label: z.string().optional().describe("Human label shown in template editor / Etiqueta legible"),
  defaultValue: z.string().optional().describe("Fallback value if no override supplied / Valor por defecto"),
});

const PERIOD_OVERRIDES = z
  .object({
    quarter: z.union([z.string(), z.number()]).optional(),
    year: z.union([z.string(), z.number()]).optional(),
    month: z.union([z.string(), z.number()]).optional(),
  })
  .optional()
  .describe(
    "Override template period variables in the bulk send / Sobrescribir variables de periodo (trimestre, ano, mes)",
  );

export function registerGestoriaTools(server: McpServer, client: IFrihetClient): void {
  // -- gestoria_message_send ------------------------------------------------

  server.registerTool(
    "gestoria_message_send",
    {
      title: "Send Gestoria Message",
      description:
        "NOT IMPLEMENTED, do not call: send a message in a contextual thread between a gestor (accountant) and a client. " +
        "The Frihet backend answers HTTP 501 to POST /v1/gestoria/messages: no message is sent. " +
        "Not available, described for reference: threads attach to a document request, a filing item, or a fiscal obligation — " +
        "context is preserved so both sides see what the message is about. " +
        "Useful for chasing a missing document, replying to a client's question, or " +
        "annotating a presentation. " +
        "Example: workspaceId='ws_abc', parentType='documentRequest', parentId='dr_q3_iva', body='Falta el extracto bancario de septiembre'. " +
        "/ NO IMPLEMENTADO, no llamar: enviar un mensaje en un hilo contextual entre gestor y cliente. " +
        "El backend de Frihet responde HTTP 501 a POST /v1/gestoria/messages: no se envía el mensaje. " +
        "No disponible; se describe como referencia: los hilos se anclan a una solicitud de documento, presentación u obligación fiscal — " +
        "ambas partes ven a qué se refiere. Útil para pedir documentos, responder dudas o anotar presentaciones.",
      annotations: CREATE_ANNOTATIONS,
      inputSchema: {
        workspaceId: z
          .string()
          .min(1)
          .describe("Client workspace ID the thread belongs to / ID del espacio de trabajo del cliente"),
        parentType: PARENT_TYPE,
        parentId: z.string().min(1).describe("ID of the parent entity (document request / filing item / obligation) / ID de la entidad padre"),
        body: z
          .string()
          .min(1)
          .max(4000)
          .describe("Message body (plain text, 1-4000 chars) / Cuerpo del mensaje (texto plano)"),
      },
      outputSchema: gestoriaMessageSendResultOutput,
    },
    async ({ workspaceId, parentType, parentId, body }) =>
      withToolLogging("gestoria_message_send", () =>
        withBackendGuard("gestoria_message_send", "/v1/gestoria/messages", async () => {
          const result = await client.sendGestoriaMessage({ workspaceId, parentType, parentId, body });
          return {
            content: [mutateContent(formatRecord("Message sent", result))],
            structuredContent: result as unknown as Record<string, unknown>,
          };
        }),
      ),
  );

  // -- gestoria_messages_list -----------------------------------------------

  server.registerTool(
    "gestoria_messages_list",
    {
      title: "List Gestoria Messages",
      description:
        "NOT IMPLEMENTED, do not call: list messages in a contextual gestor/cliente thread, newest first. " +
        "The Frihet backend answers HTTP 501 to GET /v1/gestoria/messages: no messages are returned. " +
        "Not available, described for reference: use `before` (message ID or ISO timestamp) to paginate backwards through history. " +
        "Returns up to `limit` messages plus a `hasMore` flag so the agent knows when to stop. " +
        "/ NO IMPLEMENTADO, no llamar: listar los mensajes de un hilo gestor/cliente, los más recientes primero. " +
        "El backend de Frihet responde HTTP 501 a GET /v1/gestoria/messages: no se devuelven mensajes. " +
        "No disponible; se describe como referencia: usa `before` (ID o fecha) para paginar hacia atrás. Devuelve hasta `limit` mensajes con el indicador `hasMore`.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        workspaceId: z.string().min(1).describe("Client workspace ID / ID del espacio de trabajo"),
        parentType: PARENT_TYPE,
        parentId: z.string().min(1).describe("ID of the parent entity / ID de la entidad padre"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Max messages to return (1-100, default 50) / Mensajes maximos"),
        before: z
          .string()
          .optional()
          .describe("Cursor: messages older than this (message ID or ISO date) / Cursor: mensajes anteriores a este"),
      },
      outputSchema: z.object({
        messages: z.array(gestoriaMessageItemOutput),
        hasMore: z.boolean(),
      }).passthrough(),
    },
    async ({ workspaceId, parentType, parentId, limit, before }) =>
      withToolLogging("gestoria_messages_list", () =>
        withBackendGuard("gestoria_messages_list", "/v1/gestoria/messages", async () => {
          const result = await client.listGestoriaMessages({
            workspaceId,
            parentType,
            parentId,
            limit,
            before,
          });
          const count = Array.isArray(result.messages) ? result.messages.length : 0;
          return {
            content: [
              listContent(
                `Loaded ${count} message${count === 1 ? "" : "s"} for ${parentType}:${parentId}` +
                  (result.hasMore ? " (more available — paginate with `before`)" : ""),
              ),
            ],
            structuredContent: result as unknown as Record<string, unknown>,
          };
        }),
      ),
  );

  // -- gestoria_template_create ---------------------------------------------

  server.registerTool(
    "gestoria_template_create",
    {
      title: "Create Gestoria Template",
      description:
        "Create a reusable document request template that the gestor can bulk-send to many " +
        "client workspaces. Template body supports plain-text variable interpolation " +
        "(e.g. `{{quarter}}`, `{{year}}`). `dueDateOffsetDays` sets when the request is due " +
        "relative to the bulk-send date. `attachmentRequired=true` enforces clients to upload " +
        "a file before marking complete. " +
        "Example: name='IVA trimestral', title='Documentacion IVA {{quarter}}/{{year}}', " +
        "description='Adjunta extractos bancarios y facturas emitidas del {{quarter}}', " +
        "dueDateOffsetDays=14, attachmentRequired=true. " +
        "/ Crea una plantilla de solicitud de documento reutilizable que el gestor puede enviar en masa a varios espacios cliente.",
      annotations: CREATE_ANNOTATIONS,
      inputSchema: {
        name: z
          .string()
          .min(1)
          .max(120)
          .describe("Internal template name (shown to gestor only) / Nombre interno"),
        title: z
          .string()
          .min(1)
          .max(200)
          .describe("Title rendered to the client (supports {{variables}}) / Titulo visible al cliente"),
        description: z
          .string()
          .min(1)
          .max(4000)
          .describe("Description / instructions for the client (supports {{variables}}) / Descripcion e instrucciones"),
        dueDateOffsetDays: z
          .number()
          .int()
          .min(0)
          .max(365)
          .describe("Days from send until due (0-365) / Dias desde envio hasta vencimiento"),
        attachmentRequired: z
          .boolean()
          .optional()
          .describe("Require an uploaded file before completion (default: false) / Requiere archivo"),
        variables: z
          .array(TEMPLATE_VARIABLE)
          .optional()
          .describe("Variable definitions for interpolation / Definiciones de variables"),
      },
      outputSchema: gestoriaTemplateCreateResultOutput,
    },
    async ({ name, title, description, dueDateOffsetDays, attachmentRequired, variables }) =>
      withToolLogging("gestoria_template_create", () =>
        withBackendGuard("gestoria_template_create", "/v1/gestoria/templates", async () => {
          const result = await client.createGestoriaTemplate({
            name,
            title,
            description,
            dueDateOffsetDays,
            attachmentRequired,
            variables,
          });
          return {
            content: [mutateContent(formatRecord("Template created", result))],
            structuredContent: result as unknown as Record<string, unknown>,
          };
        }),
      ),
  );

  // -- gestoria_template_bulk_send ------------------------------------------

  server.registerTool(
    "gestoria_template_bulk_send",
    {
      title: "Bulk Send Gestoria Template",
      description:
        "NOT IMPLEMENTED, do not call: send the same document request template to up to 500 client workspaces in one call. " +
        "The Frihet backend answers HTTP 501 to POST /v1/gestoria/templates/bulk-send: nothing is sent to any client. " +
        "Not available, described for reference: each spawned request triggers the per-client notification handler (email + in-app). " +
        "Honours `allowGestoriaCommunications=false` on the client user doc (opt-out). " +
        "Uses `periodOverrides` to plug runtime values (quarter/year/month) into template variables. " +
        "Returns a per-client outcome with success count, failures, and total wall-clock duration. " +
        "Trust Area: RGPD — recipients must already have granted accountant access. " +
        "Example: templateId='tpl_iva_q', clientWorkspaceIds=['ws_a','ws_b','ws_c'], periodOverrides={quarter:3, year:2026}. " +
        "/ NO IMPLEMENTADO, no llamar: enviar la misma plantilla a hasta 500 espacios cliente en una sola operación. " +
        "El backend de Frihet responde HTTP 501 a POST /v1/gestoria/templates/bulk-send: no se envía nada a los clientes. " +
        "No disponible; se describe como referencia: respeta el opt-out `allowGestoriaCommunications=false`.",
      annotations: CREATE_ANNOTATIONS,
      inputSchema: {
        templateId: z.string().min(1).describe("Template ID (from `gestoria_template_create`) / ID de la plantilla"),
        clientWorkspaceIds: z
          .array(z.string().min(1))
          .min(1)
          .max(500)
          .describe("Target client workspace IDs (1-500) / IDs de espacios cliente destino"),
        periodOverrides: PERIOD_OVERRIDES,
      },
      outputSchema: gestoriaBulkSendResultOutput,
    },
    async ({ templateId, clientWorkspaceIds, periodOverrides }) =>
      withToolLogging("gestoria_template_bulk_send", () =>
        withBackendGuard("gestoria_template_bulk_send", "/v1/gestoria/templates/bulk-send", async () => {
          const result = await client.bulkSendGestoriaTemplate({
            templateId,
            clientWorkspaceIds,
            periodOverrides,
          });
          const success = typeof result.success === "number" ? result.success : 0;
          const failed = Array.isArray(result.failed) ? result.failed.length : 0;
          return {
            content: [
              mutateContent(
                `Bulk send complete: ${success} succeeded, ${failed} failed of ${clientWorkspaceIds.length} targets.`,
              ),
            ],
            structuredContent: result as unknown as Record<string, unknown>,
          };
        }),
      ),
  );

  // -- gestoria_aging_consolidated ------------------------------------------

  server.registerTool(
    "gestoria_aging_consolidated",
    {
      title: "Consolidated AR Aging (Gestoria)",
      description:
        "Get a cross-client AR aging report for a gestor — totals bucketed by current / 1-30 / 31-60 / 61-90 / 90+ days " +
        "overdue, a per-workspace breakdown and the top debtors (not single invoices), per currency. " +
        "The ERP requires POST /v1/gestoria/aging with a body listing the 1 to 200 workspaces to include " +
        "(`workspaceIds` is required: no default when omitted). " +
        "Amounts in different currencies are not added up: with several, the consolidated totals are null. " +
        "Failed workspaces make the report partial; rejected ones are not authorised; no total includes either. " +
        "Useful for dunning prioritisation and end-of-month chase lists. " +
        "/ Obtiene un informe de antiguedad de saldos cruzando los clientes del gestor — " +
        "totales por tramo (al dia / 1-30 / 31-60 / 61-90 / 90+ dias), desglose por espacio y top deudores por moneda, sin facturas vencidas sueltas. Con varias monedas, los totales consolidados son null; con espacios sin calcular, informe parcial; los rechazados tampoco entran en los totales. " +
        "Util para priorizar reclamaciones y listas de cobro de fin de mes.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        workspaceIds: z
          .array(z.string().min(1))
          .min(1)
          .max(200)
          .describe("Workspace IDs to include, 1 to 200 (required, no default when omitted) / IDs de espacios a incluir (de 1 a 200)"),
        asOf: z.iso
          .date()
          .optional()
          .describe("Reference date in ISO 8601 (YYYY-MM-DD). Defaults to today / Fecha de referencia"),
      },
      outputSchema: gestoriaAgingConsolidatedOutput,
    },
    async ({ workspaceIds, asOf }) => {
      // Set when the answer lacks a required list: an error is thrown so the wrapper
      // logs and counts the call as failed, and this plain answer replaces the
      // shared one.
      let incomplete: { content: ReturnType<typeof getContent>[]; isError: true } | undefined;
      const answer = await withToolLogging("gestoria_aging_consolidated", () =>
        withBackendGuard("gestoria_aging_consolidated", "/v1/gestoria/aging", async () => {
          const result = await client.getGestoriaAgingConsolidated({ workspaceIds, asOf });
          const missing = AGING_REQUIRED_LISTS.filter((field) => !Array.isArray(result[field]));
          if (missing.length > 0) {
            incomplete = {
              content: [{
                ...getContent(
                  `Error: the aging answer is incomplete (missing or not a list: ${missing.join(", ")}), ` +
                    "so it cannot be shown as a complete or partial report. No report is returned. " +
                    "/ La respuesta de antigüedad de saldos está incompleta; no se devuelve informe.",
                ),
                annotations: ERROR_CONTENT_ANNOTATIONS,
              }],
              isError: true,
            };
            throw new Error(`gestoria aging answer without ${missing.join(", ")}`);
          }
          const failed = result.failedWorkspaceIds as unknown[];
          // `partial` means what the OpenAPI says: some requested workspace failed.
          // Rejected ones are excluded (not authorised), not partial. The API can
          // mark a report partial, but never hide a failed workspace.
          const report = { ...result, partial: result.partial === true || failed.length > 0 };
          return {
            content: [getContent(`${agingSummary(report, new Set(workspaceIds).size)}\n\n${formatRecord("Aging report", report)}`)],
            structuredContent: report as unknown as Record<string, unknown>,
          };
        }),
      );
      return incomplete ?? answer;
    },
  );
}

const AGING_ID_LIST_LIMIT = 10;

/** Lists the report cannot be shown without; the output schema requires the same ones. */
const AGING_REQUIRED_LISTS = ["workspaces", "rejectedWorkspaceIds", "failedWorkspaceIds", "currencySummaries"] as const;

function idList(ids: unknown[], field: string): string {
  const shown = ids.slice(0, AGING_ID_LIST_LIMIT).map(String).join(", ");
  const more = ids.length - AGING_ID_LIST_LIMIT;
  return more > 0 ? `${shown} and ${more} more in ${field}` : shown;
}

/** An amount as the API gave it: a number, "null", or "not given" when absent. Never a filled-in 0. */
function amount(value: unknown): string {
  if (typeof value === "number") return String(value);
  return value === null ? "null" : "not given";
}

function currencyOf(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? value : "currency not given";
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/**
 * Plain-language header for the aging report. States partiality and the
 * currency rule first; it never sums currencies and never fills a null total.
 */
function agingSummary(report: Record<string, unknown>, requested: number): string {
  const workspaces = Array.isArray(report.workspaces) ? report.workspaces : [];
  const rejected = Array.isArray(report.rejectedWorkspaceIds) ? report.rejectedWorkspaceIds : [];
  const failed = Array.isArray(report.failedWorkspaceIds) ? report.failedWorkspaceIds : [];
  const summaries = (Array.isArray(report.currencySummaries) ? report.currencySummaries : []) as Array<Record<string, unknown>>;
  const asOf = typeof report.asOf === "string" ? report.asOf : "(date not given)";
  const lines = [
    `Consolidated AR aging as of ${asOf}: ${workspaces.length} of ${plural(requested, "requested workspace")} reported.`,
  ];
  if (report.partial === true) {
    lines.push(
      failed.length > 0
        ? `PARTIAL REPORT: ${failed.length} failed (could not be checked or computed in this request): ${idList(failed, "failedWorkspaceIds")}. ` +
          "No data is returned for them and every total below excludes them; they are not zero balances."
        : "PARTIAL REPORT: the API marks this report partial.",
    );
  }
  if (rejected.length > 0) {
    lines.push(
      `EXCLUDED: ${rejected.length} rejected (caller is not an authorised member): ${idList(rejected, "rejectedWorkspaceIds")}. ` +
        "No data, in no total; they are not zero balances.",
    );
  }
  if (summaries.length === 0) {
    lines.push(`No open balance in the ${plural(workspaces.length, "reported workspace")}.`);
    return lines.join("\n");
  }
  lines.push("Open balance by currency (never summed across currencies):");
  for (const s of summaries) {
    const b = s.buckets;
    const buckets = b !== null && typeof b === "object"
      ? (() => {
          const r = b as Record<string, unknown>;
          return `current ${amount(r.current)} · 1-30 ${amount(r.days1_30)} · 31-60 ${amount(r.days31_60)} · ` +
            `61-90 ${amount(r.days61_90)} · 90+ ${amount(r.days90plus)}`;
        })()
      : "buckets not given";
    lines.push(`- ${currencyOf(s.currency)}: total ${amount(s.grandTotal)}, overdue ${amount(s.totalOverdue)} (${buckets})`);
  }
  if (summaries.length === 1 && typeof report.consolidatedTotal === "number") {
    const currency = currencyOf(summaries[0].currency);
    lines.push(`Consolidated total: ${report.consolidatedTotal} ${currency}, overdue ${amount(report.consolidatedOverdue)} ${currency}.`);
  } else if (summaries.length > 1) {
    lines.push(
      `No single consolidated total: open balances span ${summaries.length} currencies ` +
        `(${summaries.map((s) => currencyOf(s.currency)).join(", ")}), so the consolidated totals are not given as one number.`,
    );
  } else {
    lines.push("The API returned no consolidated total for this currency; use the per-currency line above.");
  }
  return lines.join("\n");
}
