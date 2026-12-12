/**
 * Shared utilities for MCP tool handlers.
 *
 * This module is used by both the local (stdio) and remote (Cloudflare Workers)
 * MCP servers. It must NOT import concrete classes from either client — error
 * detection uses duck-typing (checking for `statusCode`/`errorCode` properties)
 * so it works regardless of which FrihetApiError class threw the error. The
 * client-owned predicate separately verifies local validation provenance.
 */

import type { ToolAnnotations, Annotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v4";
import type { PaginatedResponse } from "../types.js";
import { log, logToolCall } from "../logger.js";
import { recordToolCall } from "../metrics.js";
import { sanitizeServerRemediation } from "../redaction.js";
import { isLocalInputValidationError } from "../client.js";

/* ------------------------------------------------------------------ */
/*  Safety annotations for MCP tool registrations                      */
/* ------------------------------------------------------------------ */

export const READ_ONLY_ANNOTATIONS: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
export const CREATE_ANNOTATIONS: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
export const UPDATE_ANNOTATIONS: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
export const DELETE_ANNOTATIONS: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;

/* ------------------------------------------------------------------ */
/*  Content annotations for tool responses                             */
/* ------------------------------------------------------------------ */

// MCP permits fractional priorities, but some clients (including Codex CLI
// 0.153.4) fail to decode them. Omit this optional hint on read responses while
// retaining their audience. See https://github.com/openai/codex/issues/38979.
/** List operations: useful to both user and assistant for navigation. */
export const LIST_CONTENT_ANNOTATIONS: Annotations = {
  audience: ["user", "assistant"],
} as const;

/** Get/read operations: useful to both user and assistant. */
export const GET_CONTENT_ANNOTATIONS: Annotations = {
  audience: ["user", "assistant"],
} as const;

/** Mutating operations (create/update/delete): primarily for the user, highest priority. */
export const MUTATE_CONTENT_ANNOTATIONS: Annotations = {
  audience: ["user"],
  priority: 1.0,
} as const;

/** Error responses: always high priority, always for the user. */
export const ERROR_CONTENT_ANNOTATIONS: Annotations = {
  audience: ["user"],
  priority: 1.0,
} as const;

/* ------------------------------------------------------------------ */
/*  Content block type                                                 */
/* ------------------------------------------------------------------ */

export interface AnnotatedTextContent {
  type: "text";
  text: string;
  annotations?: Annotations;
}

/* ------------------------------------------------------------------ */
/*  Response size guard                                                */
/* ------------------------------------------------------------------ */

const MAX_RESPONSE_CHARS = 80_000; // ~20,000 tokens safety margin

export function truncateResponse(
  text: string,
  truncatedNotice = '\n\n[Response truncated. Use pagination (limit/offset) to retrieve smaller result sets.]',
): string {
  if (text.length <= MAX_RESPONSE_CHARS) return text;
  return text.slice(0, MAX_RESPONSE_CHARS) + truncatedNotice;
}

/** Shape of errors thrown by any FrihetClient implementation. */
interface FrihetApiErrorLike {
  statusCode: number;
  errorCode: string;
  message: string;
  detail?: unknown;
}

function isFrihetApiError(error: unknown): error is FrihetApiErrorLike {
  return (
    typeof error === "object" &&
    error !== null &&
    "statusCode" in error &&
    "errorCode" in error &&
    typeof (error as FrihetApiErrorLike).statusCode === "number" &&
    typeof (error as FrihetApiErrorLike).errorCode === "string" &&
    typeof (error as FrihetApiErrorLike).message === "string"
  );
}

/** Error class names safe to echo from the unexpected-error path. */
const UNEXPECTED_ERROR_CLASSES = new Set([
  "FrihetApiError",
  "TypeError",
  "SyntaxError",
  "RangeError",
  "AbortError",
  "ZodError",
]);

const FORBIDDEN_FRIENDLY_MESSAGE =
  "Access denied. Reconnect Frihet or use configured credentials with permission for this action. / Acceso denegado. Vuelve a conectar Frihet o usa credenciales con permiso para esta accion.";

/**
 * Static, provider-independent remediation hints keyed by normalized backend
 * `errorCode`. Never interpolate `error.message`, `error.detail`, or IDs here.
 */
export const STATIC_ERROR_CODE_REMEDIATION: Readonly<Record<string, string>> = {
  IDEMPOTENCY_KEY_REUSED:
    "The same Idempotency-Key was reused with a different request payload. Reconcile the existing record before deciding whether to retry with a new key. / La misma Idempotency-Key se reutilizó con otros parámetros. Consulta el registro existente antes de decidir si reintentar con una nueva clave.",
  INVOICE_STATUS_PRECONDITION_FAILED:
    "The invoice status changed or does not allow this operation. Read the invoice with get_invoice before retrying. / El estado de la factura cambió o no permite esta operación. Consulta la factura con get_invoice antes de reintentar.",
  INVOICE_REVISION_PRECONDITION_FAILED:
    "The invoice was modified concurrently (stale revision). Read the latest invoice with get_invoice before retrying. / La factura fue modificada concurrentemente. Consulta la última versión con get_invoice antes de reintentar.",
  TRANSACTION_CONFLICT:
    "Concurrent update conflict on this record. Read the current record state before retrying. / Conflicto de actualización concurrente en este registro. Consulta el estado actual antes de reintentar.",
  CLIENT_NAME_AMBIGUOUS:
    "Several clients in this workspace share that name, so no draft was created and no document number was reserved. Identify the intended client (for example from its most recent invoice) and retry with its clientId (with a NEW idempotencyKey if you sent one: a key stays bound to the original request); if this connector does not accept clientId, ask the user to resolve the duplicate contacts in Frihet first. / Varios clientes comparten ese nombre: no se creó ningún borrador ni se reservó número. Identifica el cliente correcto (p. ej. por su última factura) y reintenta con su clientId (con una idempotencyKey NUEVA si enviaste una: la clave queda ligada a la petición original); si este conector no admite clientId, pide al usuario que resuelva los contactos duplicados en Frihet.",
  CLIENT_NOT_FOUND_BY_NAME:
    "No client matches that name and client creation was disabled, so nothing was created or numbered. Check the name or pass the clientId of an existing client. / Ningún cliente coincide con ese nombre y la creación estaba desactivada: no se creó ni numeró nada. Revisa el nombre o pasa el clientId de un cliente existente.",
  CLIENT_NOT_FOUND:
    "No client with that clientId exists in this workspace; if this was an invoice creation, nothing was created or numbered. Look the client up with list_clients (or from one of its previous invoices) and retry with a valid clientId, or send clientName instead. / No existe ningún cliente con ese clientId en este espacio de trabajo; si era la creación de una factura, no se creó ni numeró nada. Búscalo con list_clients (o en una factura anterior) y reintenta con un clientId válido, o envía clientName.",
  ALREADY_ISSUED:
    "This document has already been issued and cannot be issued or edited as a draft again. Read the current record or create a credit note if rectification is needed. / Este documento ya fue emitido y no puede volver a emitirse o editarse como borrador. Consulta el registro actual o crea una rectificativa si corresponde.",
  PERIOD_CLOSED:
    "The target fiscal/accounting period is closed. Check the accounting period status before retrying in an open period. / El periodo fiscal/contable está cerrado. Comprueba el estado del periodo antes de reintentar.",
  ORIGINAL_INVOICE_IS_DRAFT:
    "A credit note cannot be created for a draft invoice. Issue or finalize the original invoice first, or edit/delete the draft directly. / No se puede crear una rectificativa sobre una factura en borrador. Emite primero la factura original o edita/elimina el borrador.",
  ORIGINAL_INVOICE_FULLY_CREDITED:
    "The original invoice has already been fully credited. Read the invoice and existing credit notes before taking further action. / La factura original ya ha sido abonada en su totalidad. Consulta la factura y sus rectificativas antes de continuar.",
  PLAN_UPGRADE_REQUIRED:
    "This action requires a higher Frihet workspace plan. Check current plan limits with get_business_context and upgrade the workspace plan if needed. / Esta acción requiere un plan superior de Frihet. Revisa los límites del plan actual con get_business_context.",
  EXPENSE_LEDGER_POSTED_NOT_DELETABLE:
    "This expense already has live entries posted to the general ledger and cannot be deleted via API or MCP. Use the Frihet web app to reverse the ledger posting and delete the expense. / Este gasto ya tiene asientos vivos contabilizados en el libro diario y no puede eliminarse por API o MCP. Usa la aplicación web de Frihet para revertir el asiento y eliminar el gasto.",
  EXPENSE_BOOKED_NOT_DELETABLE:
    "This expense has a vendor invoice number (booked) and cannot be deleted via API or MCP. Use the Frihet web app to manage or reverse the booked expense. / Este gasto tiene un número de factura de proveedor (contabilizado) y no puede eliminarse por API o MCP. Usa la aplicación web de Frihet para gestionarlo o revertirlo.",
  EXPENSE_BILLED_INVOICE_NOT_DELETABLE:
    "This expense is linked to an issued or locked invoice and cannot be deleted via API or MCP. Inspect or rectify the linked invoice in the Frihet web app first. / Este gasto está vinculado a una factura emitida o bloqueada y no puede eliminarse por API o MCP. Revisa o rectifica primero la factura vinculada en la aplicación web de Frihet.",
  PO_BILLED_EXPENSE_NOT_DELETABLE:
    "This expense was billed from a purchase order and cannot be deleted via API or MCP. Manage it from the originating purchase order in the Frihet web app. / Este gasto fue facturado desde un pedido de compra y no puede eliminarse por API o MCP. Gestiónalo desde el pedido de compra de origen en la aplicación web de Frihet.",
};

/**
 * Maps an error to a user-friendly MCP tool response with error annotations.
 * Emits structured log entries for all errors.
 */
export function handleToolError(error: unknown, toolName?: string): {
  content: AnnotatedTextContent[];
  structuredContent?: Record<string, unknown>;
  isError: true;
  _meta?: Record<string, unknown>;
} {
  // NOTE: FrihetApiError carries the backend `requestId`, but it is NOT echoed
  // here: `requestId` is in SENSITIVE_FIELD_NAMES (src/redaction.ts), whose
  // values must not leave the process. Surfacing it needs an explicit policy
  // change, not a side effect of error formatting.
  if (isFrihetApiError(error)) {
    const loggedMessage = error.statusCode === 403 ? "Forbidden" : error.message;
    const loggedCode = error.statusCode === 403 ? "forbidden" : error.errorCode;
    log({
      level: "error",
      message: `API error: ${error.statusCode} ${loggedCode}: ${loggedMessage}`,
      tool: toolName,
      operation: "tool_error",
      error: {
        message: loggedMessage,
        code: loggedCode,
        statusCode: error.statusCode,
      },
    });

    const messages: Record<number, string> = {
      400: "Bad request. Check your input parameters. / Solicitud incorrecta. Revisa los parametros.",
      401: "Authentication failed. Reconnect Frihet or check the configured credentials. / Autenticacion fallida. Vuelve a conectar Frihet o revisa las credenciales configuradas.",
      403: FORBIDDEN_FRIENDLY_MESSAGE,
      404: "Resource not found. / Recurso no encontrado.",
      405: "Method not allowed. / Metodo no permitido.",
      409: "Conflict or precondition failed. Inspect the current record before retrying. / Conflicto o precondición incumplida. Revisa el estado actual antes de reintentar.",
      413: "Request body too large (max 1MB). / Cuerpo de la solicitud demasiado grande (max 1MB).",
      422: "Unprocessable entity. Semantic validation failed. / Entidad no procesable. Falló la validación semántica.",
      429: "Rate limit exceeded. Try again later. / Limite de peticiones excedido. Intenta mas tarde.",
      500: "Internal server error. Try again later. / Error interno del servidor.",
      503: "Frihet could not confirm the request outcome because the network connection failed.",
    };

    const transportOutcomeUnknown =
      error.errorCode === "request_timeout" || error.errorCode === "network_error";
    const operationOutcomeUnknown =
      transportOutcomeUnknown
      || error.errorCode === "response_timeout"
      || error.errorCode === "invalid_response_after_success"
      || (error.statusCode >= 500 && error.statusCode <= 599)
      || (
        error.statusCode === 409
        && error.errorCode.toUpperCase() === "IDEMPOTENCY_REQUEST_IN_PROGRESS"
      );
    // Fixed booleans only: private output profiles must preserve definitive
    // API denial semantics without forwarding provider text, codes or IDs.
    const definitiveDenial = !operationOutcomeUnknown
      && (error.statusCode === 404 || error.statusCode === 403);
    const localValidationRejected = !operationOutcomeUnknown && error.statusCode === 400
      && isLocalInputValidationError(error);
    const requestRejected = !operationOutcomeUnknown && error.statusCode === 400
      && !localValidationRejected;
    const conflict = !operationOutcomeUnknown && error.statusCode === 409;

    const normalizedErrorCode = error.errorCode.toUpperCase();
    const staticHint =
      !operationOutcomeUnknown
      && !localValidationRejected
      && (error.statusCode === 400 || error.statusCode === 403 || error.statusCode === 404 || error.statusCode === 409 || error.statusCode === 422)
      && Object.hasOwn(STATIC_ERROR_CODE_REMEDIATION, normalizedErrorCode)
        ? STATIC_ERROR_CODE_REMEDIATION[normalizedErrorCode]
        : undefined;

    let friendlyMessage: string;
    if (operationOutcomeUnknown) {
      friendlyMessage = "Frihet could not confirm whether this request completed. Read the current record before deciding whether to retry. / Frihet no pudo confirmar si la solicitud se completó. Consulta el estado actual antes de decidir si reintentar.";
    } else if (localValidationRejected) {
      friendlyMessage = "Input validation failed before sending the request. No action was performed. Correct the ID and input parameters before retrying. / La validación falló antes de enviar la solicitud. No se realizó ninguna acción. Corrige el ID y los parámetros antes de reintentar.";
    } else if (error.statusCode === 413 && error.errorCode === "payload_too_large") {
      friendlyMessage = `Document response too large: ${error.message} / Respuesta de documento demasiado grande.`;
    } else if (error.statusCode === 403) {
      const guidance = sanitizeServerRemediation(error.detail, error.errorCode)
        ?? sanitizeServerRemediation(error.message, error.errorCode);
      friendlyMessage = guidance
        ? `${FORBIDDEN_FRIENDLY_MESSAGE} Server guidance: ${guidance}`
        : FORBIDDEN_FRIENDLY_MESSAGE;
    } else {
      friendlyMessage = messages[error.statusCode]
        ?? `API error ${error.statusCode}. Contact support if this persists.`;
    }

    if (staticHint) {
      friendlyMessage = `${friendlyMessage} ${staticHint}`;
    }

    return {
      content: [
        {
          type: "text",
          text: `Error: ${friendlyMessage}`,
          annotations: ERROR_CONTENT_ANNOTATIONS,
        },
      ],
      isError: true,
      ...(error.statusCode === 401 || operationOutcomeUnknown || definitiveDenial || localValidationRejected || requestRejected || conflict
        ? {
            _meta: {
              ...(definitiveDenial
                ? { [error.statusCode === 404 ? "io.frihet/resourceNotFound" : "io.frihet/accessDenied"]: true }
                : {}),
              ...(error.statusCode === 401
                ? { "io.frihet/authenticationRequired": true }
                : {}),
              ...(localValidationRejected
                ? { "io.frihet/localValidationRejected": true }
                : {}),
              ...(requestRejected
                ? { "io.frihet/requestRejected": true }
                : {}),
              ...(conflict
                ? { "io.frihet/conflict": true }
                : {}),
              ...(operationOutcomeUnknown
                ? { "io.frihet/operationOutcomeUnknown": true }
                : {}),
              ...(transportOutcomeUnknown
                ? { "io.frihet/transportOutcomeUnknown": true }
                : {}),
            },
          }
        : {}),
    };
  }

  const errMsg = error instanceof Error ? error.stack ?? error.message : String(error);
  log({
    level: "error",
    message: `Unexpected error: ${errMsg}`,
    tool: toolName,
    operation: "tool_error",
    error: {
      message: error instanceof Error ? error.message : String(error),
      code: error instanceof Error ? error.name : "unknown",
    },
  });

  // Class name only, from a fixed allowlist — never the message, stack, or an
  // arbitrary `name` (a thrown object can set `name` to any identifier-shaped
  // value, including a secret).
  const errorClass = error instanceof Error && UNEXPECTED_ERROR_CLASSES.has(error.name)
    ? error.name
    : "UnknownError";
  return {
    content: [{
      type: "text",
      text: `Error: An unexpected error occurred (${errorClass}). Contact support if this persists.`,
      annotations: ERROR_CONTENT_ANNOTATIONS,
    }],
    structuredContent: { error: "unexpected_error", errorClass },
    isError: true,
  };
}

/**
 * Formats a paginated API response into readable text.
 */
export function formatPaginatedResponse(
  resourceName: string,
  response: PaginatedResponse<Record<string, unknown>>,
): string {
  const lines: string[] = [
    `Found ${response.total} ${resourceName} (showing ${response.data.length}, offset ${response.offset}):`,
    "",
  ];

  for (const item of response.data) {
    lines.push(JSON.stringify(item, null, 2));
    lines.push("---");
  }

  const hasMoreByTotal = response.total > response.offset + response.data.length;
  const isTruncatedScanWindow = Boolean(
    response.nextCursor && response.data.length < response.limit,
  );

  if (isTruncatedScanWindow && response.nextCursor) {
    lines.push(
      `More results available beyond the current scan window. Continue with after='${response.nextCursor}' to fetch the next page.`,
    );
  } else if (hasMoreByTotal) {
    const nextOffset = response.offset + response.data.length;
    lines.push(
      `More results available. Use offset=${nextOffset} to see the next page.`,
    );
    if (response.nextCursor) {
      lines.push(
        `Cursor pagination: use after='${response.nextCursor}' for efficient cursor-based pagination.`,
      );
    }
  } else if (response.nextCursor) {
    lines.push(
      `Cursor pagination: use after='${response.nextCursor}' for efficient cursor-based pagination.`,
    );
  }

  return truncateResponse(lines.join("\n"));
}

/** Format an exhaustive list whose backend exposes no pagination controls. */
export function formatUnpaginatedListResponse<T extends object>(
  resourceName: string,
  response: { data: T[]; total: number },
): string {
  const lines = [`Found ${response.total} ${resourceName}:`, ""];
  for (const item of response.data) {
    lines.push(JSON.stringify(item, null, 2));
    lines.push("---");
  }
  return truncateResponse(lines.join("\n"), "\n\n[Response truncated.]");
}

/**
 * Formats a single record for display.
 */
export function formatRecord(
  label: string,
  record: object,
): string {
  return truncateResponse(`${label}:\n${JSON.stringify(record, null, 2)}`);
}

/**
 * Builds an annotated content block for list/search responses.
 */
export function listContent(text: string): AnnotatedTextContent {
  return { type: "text", text, annotations: LIST_CONTENT_ANNOTATIONS };
}

/**
 * Builds an annotated content block for get/read responses.
 */
export function getContent(text: string): AnnotatedTextContent {
  return { type: "text", text, annotations: GET_CONTENT_ANNOTATIONS };
}

/**
 * Builds an annotated content block for create/update/delete responses.
 */
export function mutateContent(text: string): AnnotatedTextContent {
  return { type: "text", text, annotations: MUTATE_CONTENT_ANNOTATIONS };
}

/* ------------------------------------------------------------------ */
/*  Contextual enrichment — text appended to `content`, not structuredContent */
/* ------------------------------------------------------------------ */

/**
 * Returns agent-facing suggestions and warnings for a tool call, formatted
 * as plain text to be APPENDED to the human-readable `content` block.
 *
 * Why text, not structured fields: `structuredContent` is the strict
 * outputSchema contract. Spreading `{ _suggestions, _warnings }` into
 * structuredContent would make them undeclared enrichment (Inspector /
 * conformance failures, drift in the OpenAI reviewed surface's frozen
 * snapshot). The hints are agent-facing and deterministic from the
 * emitted data, so they belong in the text the model reads, not in the
 * JSON the schema validates. Pinned by
 * src/__tests__/paginated-strict-output.test.ts (ERP #1580): the strict
 * contract test asserts structuredContent never carries the old
 * `_suggestions` / `_warnings` keys.
 */
export function enrichResponse(
  resource: string,
  operation: string,
  data: unknown,
): string {
  const suggestions: string[] = [];
  const warnings: string[] = [];

  // After creating an invoice
  if (operation === "create" && resource === "invoices") {
    suggestions.push("update_invoice — Update this invoice (e.g. change status to 'sent')");
    suggestions.push("get_invoice — View the full invoice with calculated totals");
    const rec = data as Record<string, unknown> | undefined;
    if (rec?.status === "draft") {
      suggestions.push('update_invoice — Change status to "sent" when ready');
    }
  }

  // After listing invoices
  if (operation === "list" && resource === "invoices") {
    const items = (data as Record<string, unknown>[] | undefined);
    if (Array.isArray(items)) {
      const overdue = items.filter((i) => i.status === "overdue");
      if (overdue.length > 0) {
        warnings.push(`${overdue.length} overdue invoice(s) need attention`);
        suggestions.push("Use the overdue-followup prompt to draft payment reminders");
      }
      const drafts = items.filter((i) => i.status === "draft");
      if (drafts.length > 0) {
        suggestions.push(`${drafts.length} draft invoice(s) — review and send when ready`);
      }
    }
  }

  // After creating an expense
  if (operation === "create" && resource === "expenses") {
    suggestions.push("get_monthly_summary — Check how this affects your monthly P&L");
    suggestions.push("list_expenses — View all expenses for the period");
  }

  // After listing expenses
  if (operation === "list" && resource === "expenses") {
    const items = (data as Record<string, unknown>[] | undefined);
    if (Array.isArray(items)) {
      const uncategorized = items.filter((i) => !i.category);
      if (uncategorized.length > 0) {
        warnings.push(`${uncategorized.length} expense(s) without a category — categorize for tax deductions`);
        suggestions.push("Use the expense-batch prompt to categorize expenses in bulk");
      }
    }
  }

  // After creating a client
  if (operation === "create" && resource === "clients") {
    suggestions.push("create_invoice — Create the first invoice for this client");
    suggestions.push("create_quote — Send a quote to this new client");
  }

  // After creating a vendor
  if (operation === "create" && resource === "vendors") {
    suggestions.push("create_expense — Record an expense from this vendor");
    suggestions.push("list_vendors — View all vendors");
  }

  // After creating a quote
  if (operation === "create" && resource === "quotes") {
    suggestions.push("get_quote — View the quote with calculated totals");
    suggestions.push("create_invoice — Convert this quote to an invoice when accepted");
  }

  // After updating an invoice to paid
  if (operation === "update" && resource === "invoices") {
    const rec = data as Record<string, unknown> | undefined;
    if (rec?.status === "paid") {
      suggestions.push("get_monthly_summary — Review updated monthly revenue");
    }
  }

  // After duplicating an invoice
  if (operation === "duplicate" && resource === "invoices") {
    suggestions.push("update_invoice — Adjust line items or dates on the new invoice");
    suggestions.push("get_invoice — Review the duplicated invoice before sending");
  }

  // After deleting anything
  if (operation === "delete") {
    warnings.push("This action cannot be undone / Esta accion no se puede deshacer");
  }

  if (suggestions.length === 0 && warnings.length === 0) return "";
  const lines: string[] = [];
  if (warnings.length > 0) {
    lines.push("Warnings:");
    for (const w of warnings) lines.push(`  - ${w}`);
  }
  if (suggestions.length > 0) {
    lines.push("Suggested next steps:");
    for (const s of suggestions) lines.push(`  - ${s}`);
  }
  return "\n" + lines.join("\n");
}

/* ------------------------------------------------------------------ */
/*  Output schemas (MCP spec 2025-11-25: outputSchema + structuredContent) */
/* ------------------------------------------------------------------ */

/**
 * Wraps an item schema in a paginated envelope for list/search tools.
 *
 * The item schema is made `.partial()` (every field optional) BEFORE it goes
 * into the array. Rationale: every list/search endpoint accepts a `fields=`
 * projection (e.g. `fields=id,total` → rows shaped `{ id }`), and drafts
 * legitimately omit otherwise-populated fields (an invoice draft with no line
 * items, a null clientName). A non-partial item schema rejects the WHOLE list
 * call the moment any row is a projection or a draft — verified live: `GET
 * /invoices?fields=id,total` returns 200 with `{ id }`-shaped rows that failed
 * `invoiceItemOutput`'s required `clientName`/`items`. `.partial()` preserves
 * `.passthrough()`, so genuine fields still surface and stay documented; it only
 * drops the "required" constraint that a projection can't satisfy. Create/get
 * single-object tools keep their fuller item schemas (they return the whole row).
 */
export function paginatedOutput<T extends z.ZodObject>(
  itemSchema: T,
  opts: { projectable?: boolean } = {},
) {
  // `.partial()` is ONLY safe where the tool actually exposes a `fields=`
  // projection param (invoices, quotes, expenses, clients, products, vendors,
  // deposits, stay): a projected row legitimately carries any subset. Lists
  // whose tools expose NO `fields` param always receive full rows from the API,
  // so they keep the item schema's own required contract (an `{}` row there is
  // an API regression the schema must catch, not tolerate).
  const rowSchema = opts.projectable ? itemSchema.partial() : itemSchema;
  // Canonical envelope contract: the emitted `structuredContent` of every
  // paginated tool is exactly this object. The MCP SDK validates the runtime
  // value against this schema on every call; anything not declared here is
  // an Inspector/conformance failure. Pinned by
  // src/__tests__/paginated-strict-output.test.ts (ERP #1580). The
  // OpenAI reviewed surface's frozen snapshot (`openai-review-descriptor`)
  // is a byte contract on this shape, so adding a field here would drift
  // the snapshot — the right place for agent-facing hints is the `content`
  // text block, not `structuredContent` (see enrichResponse).
  return z.object({
    data: z.array(rowSchema),
    total: z.number(),
    limit: z.number(),
    offset: z.number(),
    nextCursor: z.string().optional(),
  });
}

/** Schema for delete operation results. */
export const deleteResultOutput = z.object({
  success: z.boolean(),
  id: z.string(),
});

/**
 * Schema for deletes of FISCAL DOCUMENTS (invoices, quotes) — the only two
 * resources where "delete" is not always a delete.
 *
 * The backend refuses to destroy a non-draft invoice/quote (VeriFactu hash
 * chain) and soft-CANCELS it instead, distinguishing the outcomes on the wire:
 * 204 = row destroyed, 200 + body = document kept with status=cancelled
 * (erp-main publicApi.ts `deleteResource`). `outcome` is what lets an agent
 * tell the user which one actually happened (GAP-12).
 *
 * Deliberately NOT folded into {@link deleteResultOutput}: that one is shared by
 * nine non-fiscal delete tools whose backend has no cancel branch, and widening
 * it would drift their published output schema for no behavioural reason.
 */
export const documentDeleteResultOutput = z.object({
  success: z.boolean(),
  id: z.string(),
  /** "deleted" = row destroyed (204). "cancelled" = document kept, status=cancelled (200). */
  outcome: z.enum(["deleted", "cancelled"]).optional(),
  /** Document status after a soft cancel (always "cancelled" when present). */
  status: z.string().optional(),
  /** Status the document held before it was cancelled (e.g. "sent", "paid"). */
  previousStatus: z.string().optional(),
  /** Backend path that performed the soft cancellation, when reported. */
  cancelledVia: z.string().optional(),
});

/**
 * Permissive structured-output schema for tools whose API returns an open
 * `Record<string, unknown>` (summaries, single-object actions, VIES/portal
 * responses). Declares NO required fields and stays `.passthrough()`, so the
 * SDK's output validation (safeParseAsync of structuredContent) can NEVER
 * reject a real response — the same over-strict-schema class of bug that made
 * invoices inoperable in #65. The `.describe()` carries the semantic intent
 * into the JSON Schema so agents (and directory scanners) still see what the
 * tool returns, without the runtime risk of pinning a shape we don't control.
 */
export function openObjectOutput(description: string) {
  return z.object({}).passthrough().describe(description);
}

/* --- Per-resource item schemas ------------------------------------ */

const lineItemSchema = z.object({
  id: z.string().optional(),
  description: z.string(),
  quantity: z.number(),
  unitPrice: z.number(),
  taxRate: z.number().optional(),
  discount: z.number().optional(),
});

export const invoiceItemOutput = z.object({
  id: z.string(),
  // clientName can be null (client not yet named) and items can be absent on a
  // draft — verified live. Kept documented but non-required so get/create/update
  // of a draft or a client-less invoice validates. `id` stays required: every
  // single-object read/create/update returns the doc id.
  clientId: z.string().optional(),
  clientName: z.string().nullable().optional(),
  items: z.array(lineItemSchema).optional(),
  issueDate: z.string().optional(),
  dueDate: z.string().optional(),
  status: z.string().optional(),
  notes: z.string().optional(),
  taxRate: z.number().optional(),
  discountRate: z.number().optional(),
  total: z.number().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

export const expenseItemOutput = z.object({
  id: z.string(),
  description: z.string(),
  amount: z.number(),
  category: z.string().optional(),
  date: z.string().optional(),
  vendorId: z.string().optional(),
  vendor: z.string().optional(),
  taxDeductible: z.boolean().optional(),
  paidDate: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

const addressOutputSchema = z.object({
  street: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  postalCode: z.string().optional(),
  country: z.string().optional(),
}).optional();

export const clientItemOutput = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string().optional(),
  phone: z.string().optional(),
  stage: z.string().optional(),
  taxId: z.string().optional(),
  address: addressOutputSchema,
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

export const productItemOutput = z.object({
  id: z.string(),
  name: z.string(),
  unitPrice: z.number(),
  description: z.string().optional(),
  taxRate: z.number().optional(),
  isActive: z.boolean().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

export const quoteItemOutput = z.object({
  id: z.string(),
  // Same draft/client-less tolerance as invoices (shared form engine).
  clientId: z.string().optional(),
  clientName: z.string().nullable().optional(),
  items: z.array(lineItemSchema).optional(),
  issueDate: z.string().optional(),
  dueDate: z.string().optional(),
  validUntil: z.string().optional(),
  notes: z.string().optional(),
  status: z.string().optional(),
  total: z.number().optional(),
  taxRate: z.number().optional(),
  discountRate: z.number().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

export const vendorItemOutput = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string().optional(),
  phone: z.string().optional(),
  taxId: z.string().optional(),
  address: addressOutputSchema,
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

/**
 * Purchase-order output (ADR 0027 S2, server-owned lifecycle).
 *
 * Fields mirror the live API shape returned by /v1/purchase-orders GETs:
 *   - `status` ∈ {draft, sent, confirmed, received, billed, cancelled}
 *   - `items[].taxRate` is optional because per-line tax rates may override
 *     the document tax rate; the family router accepts it as a string-coerced
 *     number in the request, so the response can carry it.
 *   - `currency` is an ISO 4217 code (e.g. "EUR"). It is the same code the
 *     server stamps on the stored doc.
 *   - `createdAt`/`updatedAt` are ISO 8601; `issueDate`/`expectedDate` are
 *     YYYY-MM-DD.
 *
 * `.passthrough()` preserves receipts (`receipts[]`) and the linked expense
 * id (`billedExpenseId`) once the order moves past `billed`, plus any
 * additional fields the server adds in later S-stages without breaking
 * downstream consumers.
 */
export const purchaseOrderItemOutput = z.object({
  id: z.string(),
  poNumber: z.string().optional(),
  vendorId: z.string().optional(),
  vendorName: z.string().optional(),
  status: z.string().optional(),
  items: z
    .array(
      z
        .object({
          description: z.string(),
          quantity: z.number(),
          unitPrice: z.number(),
          productId: z.string().optional(),
          taxRate: z.number().optional(),
        })
        .passthrough(),
    )
    .optional(),
  issueDate: z.string().optional(),
  expectedDate: z.string().optional(),
  taxRate: z.number().optional(),
  subtotal: z.number().optional(),
  tax: z.number().optional(),
  total: z.number().optional(),
  currency: z.string().optional(),
  notes: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

export const webhookItemOutput = z.object({
  id: z.string(),
  userId: z.string().optional(),
  name: z.string(),
  url: z.string(),
  events: z.array(z.string()),
  status: z.enum(["active", "inactive", "paused"]),
  metadata: z.record(z.string(), z.unknown()).optional(),
  hasSecret: z.boolean(),
  pausedReason: z.string().optional(),
  lastTriggeredAt: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  _demo: z.literal(true).optional(),
  _demoNotice: z.string().optional(),
}).strict();

/** The API may echo the signing secret on create; the shared output boundary
 * (redactPolicyOutput) withholds it, so `secret` is optional and never sent. */
export const webhookCreateOutput = webhookItemOutput.extend({
  secret: z.string().optional(),
}).strict();

/** `/webhooks` has no backend pagination contract. */
export const webhookListOutput = z.object({
  data: z.array(webhookItemOutput),
  total: z.number(),
  _demo: z.literal(true).optional(),
  _demoNotice: z.string().optional(),
}).strict();

/* --- CRM subcollection item schemas -------------------------------- */

export const contactItemOutput = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string().optional(),
  phone: z.string().optional(),
  role: z.string().optional(),
  isPrimary: z.boolean().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

export const activityItemOutput = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string(),
  description: z.string().optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  timestamp: z.string(),
  createdBy: z.enum(["system", "user"]).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  _demo: z.literal(true).optional(),
  _demoNotice: z.string().optional(),
}).strict();

export const noteItemOutput = z.object({
  id: z.string(),
  content: z.string(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

export const depositItemOutput = z.object({
  id: z.string(),
  clientId: z.string(),
  clientName: z.string().optional(),
  amount: z.number(),
  currency: z.string().optional(),
  date: z.string().optional(),
  description: z.string().optional(),
  status: z.string().optional(),
  paymentMethod: z.string().optional(),
  reference: z.string().optional(),
  notes: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

/* --- Stay item schemas ----------------------------------------------------- */

export const reservationItemOutput = z.object({
  id: z.string(),
  propertyId: z.string(),
  guestId: z.string().optional(),
  status: z.enum(["confirmed", "pending", "cancelled", "completed", "no_show"]),
  checkIn: z.string(),
  checkOut: z.string(),
  nights: z.number().int().min(1).optional(),
  guestCount: z.number().int().min(1),
  channelId: z.string().optional(),
  totalAmount: z.number().nonnegative().optional(),
  currency: z.string().optional(),
  notes: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

export const propertyItemOutput = z.object({
  id: z.string(),
  name: z.string(),
  address: z.object({
    street: z.string().optional(),
    city: z.string().optional(),
    region: z.string().optional(),
    postalCode: z.string().optional(),
    country: z.string().optional(),
  }).optional(),
  capacity: z.number().int().min(1).optional(),
  ownerName: z.string().optional(),
  licenseNumber: z.string().optional(),
  isActive: z.boolean().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

/* --- Kitchen item schemas -------------------------------------------------- */

export const kitchenTicketItemOutput = z.object({
  id: z.string(),
  stationId: z.string().optional(),
  status: z.string().optional().describe("queued | preparing | ready | served | cancelled"),
  tableRef: z.string().optional(),
  items: z.array(z.object({
    id: z.string(),
    menuItemId: z.string().optional(),
    name: z.string().optional(),
    quantity: z.number().optional(),
    notes: z.string().optional(),
    status: z.string().optional(),
  })).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

export const kitchenStationItemOutput = z.object({
  id: z.string(),
  name: z.string().optional(),
  isActive: z.boolean().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

export const kitchenMenuItemOutput = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  priceCents: z.number().int().nonnegative().optional(),
  category: z.string().optional(),
  isActive: z.boolean().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

export const kitchenFlowSummaryItemOutput = z.object({
  stationId: z.string(),
  stationName: z.string().optional(),
  openTickets: z.number().int().nonnegative(),
  oldestWaitSeconds: z.number().nonnegative().optional(),
  isBottleneck: z.boolean(),
});

/* --- POS item schemas ------------------------------------------------------ */

export const posTerminalItemOutput = z.object({
  id: z.string(),
  label: z.string().optional(),
  deviceType: z.string().optional(),
  locationId: z.string().optional(),
  // Raw stored value: Frihet-ERP apps/erp/modules/pos/schema/collections.ts
  // (posTerminals.status), returned verbatim by publicApi/families/pos.ts.
  status: z.enum(["active", "paused", "retired"]).optional(),
  stripeReaderId: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

export const posSaleItemOutput = z.object({
  id: z.string(),
  terminalId: z.string().optional(),
  status: z.enum(["succeeded", "pending", "cancelled", "refunded", "partially_refunded"]).optional(),
  amountCents: z.number().int().nonnegative().optional(),
  currency: z.string().optional(),
  paymentMethod: z.string().optional(),
  items: z.array(z.object({
    description: z.string(),
    quantity: z.number(),
    unitPriceCents: z.number().int(),
  })).optional(),
  refundedAmountCents: z.number().int().nonnegative().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

/**
 * Schema for action results (send, mark paid, apply late fee, etc.).
 *
 * Verified against the LIVE action endpoints: `POST /invoices/:id/paid` returns
 * `{ success, status, paidAt }` on the happy path but `{ message, status }` when
 * the invoice is already paid (no `success`), and NO action endpoint returns an
 * `id`. Both `success` and `id` are therefore optional; `.passthrough()` lets
 * the genuine action fields (`status`, `paidAt`, `message`, …) surface. Before
 * this relaxation every mark_paid/send call failed MCP output validation on the
 * required `success`/`id` even after the `{ data, meta }` unwrap.
 */
export const actionResultOutput = z.object({
  success: z.boolean().optional(),
  id: z.string().optional(),
  message: z.string().optional(),
  messageId: z.string().optional(),
  // Anti-envelope tripwire: with everything optional + passthrough, a raw
  // {data, meta} API envelope would otherwise VALIDATE — silently re-hiding the
  // exact bug this PR fixes if a client method ever regresses to raw request().
  // No action endpoint returns top-level `data`/`meta`; their presence with any
  // JSON value means "forgot requestUnwrapped", so reject the keys outright.
  // (zod optional() still lets a literal `undefined` VALUE through — impossible
  // over JSON/HTTP, so the tripwire covers every real transport shape.)
  data: z.never().optional(),
  meta: z.never().optional(),
}).passthrough();

/**
 * Schema for `create_credit_note` — the credit-note action returns
 * `{ success, creditNote: { id, documentNumber, originalInvoiceId, reason,
 * fullCredit } }` (verified in publicApi.ts), NOT a full invoice. It previously
 * (wrongly) declared `invoiceItemOutput`, which the action result can never
 * satisfy even after unwrapping.
 */
export const creditNoteResultOutput = z.object({
  success: z.boolean().optional(),
  creditNote: z.object({
    id: z.string().optional(),
    documentNumber: z.string().optional(),
    originalInvoiceId: z.string().optional(),
    reason: z.string().optional(),
    fullCredit: z.boolean().optional(),
    status: z.string().optional(),
    rectificationMethod: z.string().optional(),
    totalCredited: z.number().optional(),
  }).passthrough().optional(),
  // Anti-envelope tripwire — see actionResultOutput.
  data: z.never().optional(),
  meta: z.never().optional(),
}).passthrough();

/* --- Banking item schemas -------------------------------------------------- */

export const bankAccountItemOutput = z.object({
  id: z.string(),
  alias: z.string().optional(),
  ibanLast4: z.string().optional().describe("Last 4 digits of IBAN (security masked)"),
  currency: z.string().optional(),
  balance: z.number().optional(),
  lastSyncedAt: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

export const bankTransactionItemOutput = z.object({
  id: z.string(),
  accountId: z.string().optional(),
  amount: z.number(),
  currency: z.string().optional(),
  description: z.string().optional(),
  postedAt: z.string().optional(),
  category: z.string().optional(),
  status: z.enum(["pending", "posted", "excluded"]).optional(),
  matchedDocId: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

/* --- Fiscal item schemas --------------------------------------------------- */

/**
 * Modelo 303 (IVA trimestral) totals — the READ-ONLY self-assessment view the
 * shipped CF returns under `modelo303`. All amounts in EUR.
 */
const modelo303TotalsSchema = z.object({
  baseImponible: z.number().optional().describe("IVA devengado base (operaciones interiores sujetas)"),
  cuotaRepercutida: z.number().optional().describe("Output VAT (cuota repercutida)"),
  baseDeducible: z.number().optional().describe("Deductible base (input)"),
  cuotaDeducible: z.number().optional().describe("Input VAT (cuota deducible)"),
  resultado: z.number().optional().describe("Output VAT minus deductible input VAT. Interpret according to the period's regime / Cuota repercutida menos cuota deducible, según el régimen del período"),
  baseExenta: z.number().optional().describe("Base of exempt operations (zero cuota)"),
  baseNoSujetaORC: z.number().optional().describe("Intra-community / export / reverse-charge base"),
  outOfScope: z.record(z.string(), z.unknown()).optional().describe("IGIC/IPSI totals — outside the 303 self-assessment"),
}).passthrough();

/** Modelo 130 (IRPF pago fraccionado) totals returned under `modelo130`. */
const modelo130TotalsSchema = z.object({
  ingresos: z.number().optional(),
  gastos: z.number().optional(),
  rendimientoNeto: z.number().optional(),
  pagoFraccionado: z.number().optional().describe("Preliminary c12 result before unmodelled adjustments / Resultado provisional de la casilla 12 antes de ajustes no calculados"),
  retencionesSoportadas: z.number().optional().describe("IRPF withheld by clients on issued invoices"),
}).passthrough();

/** Modelo 390 (resumen anual IVA) totals returned under `modelo390`. */
const modelo390TotalsSchema = z.object({
  baseImponible: z.number().optional(),
  cuotaRepercutida: z.number().optional(),
  baseDeducible: z.number().optional(),
  cuotaDeducible: z.number().optional(),
  resultadoAnual: z.number().optional(),
  baseExenta: z.number().optional(),
  baseNoSujetaORC: z.number().optional(),
  outOfScope: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

/** Aggregate counts/totals the CF attaches under `summary`. */
const fiscalSummaryCountsSchema = z.object({
  totalRevenue: z.number().optional(),
  totalExpenses: z.number().optional(),
  invoiceCount: z.number().optional(),
  expenseCount: z.number().optional(),
  clientCount: z.number().optional(),
}).passthrough();

/**
 * Output schema for the Modelo 303/130/390 READ-ONLY summary tools.
 *
 * Aligned with the SHIPPED Cloudflare Function response (publicApi.ts), which
 * — after the client unwraps the `{ data, meta }` envelope — returns:
 *   { model, period, months, modelo303|modelo130|modelo390, summary, readonly, note }
 *
 * `model` carries the modelo code ('303'|'130'|'390'). `modeloCode` is kept as
 * an OPTIONAL alias so legacy callers/fixtures that surface `modeloCode`
 * validate too (the CF itself emits `model`). The three `modelo*` totals
 * objects are mutually exclusive per request — each is optional so any one
 * model validates. `.passthrough()` lets the genuine totals surface even where
 * a field isn't explicitly enumerated.
 */
export const fiscalModeloSummaryOutput = z.object({
  /** Modelo code as the CF emits it ('303' | '130' | '390'). */
  model: z.string().optional(),
  /** Legacy alias for `model`; optional so the CF's `model`-only shape passes. */
  modeloCode: z.string().optional(),
  period: z.string().optional().describe("YYYY-QN (303/130) or YYYY (390)"),
  months: z.array(z.string()).optional().describe("Months covered by the period (YYYY-MM)"),
  modelo303: modelo303TotalsSchema.optional(),
  modelo130: modelo130TotalsSchema.optional(),
  modelo390: modelo390TotalsSchema.optional(),
  summary: fiscalSummaryCountsSchema.optional(),
  readonly: z.literal(true).optional().describe("Marks the payload as an informational summary, never filed to AEAT"),
  note: z.string().optional(),
  // --- Legacy/back-compat fields (older summary shape) ---------------------
  totalsByRate: z.record(z.string(), z.number()).optional(),
  totalDeductible: z.number().optional(),
  totalDue: z.number().optional(),
  deadline: z.string().optional(),
}).passthrough();

export const verifactuStatusOutput = z.object({
  invoiceId: z.string(),
  lastSubmissionAt: z.string().optional(),
  hash: z.string().optional(),
  // "accepted" is what the live endpoint returns after a successful AEAT
  // submission (publicApi verifactu status: accepted = sub.status === 'accepted');
  // "not_submitted" is the tool-level mapping of the API's 404 "No VeriFactu
  // submission found" — a normal state for an invoice never sent to AEAT,
  // NOT a missing backend.
  status: z.enum(["success", "pending", "failed", "accepted", "not_submitted"]).optional(),
  accepted: z.boolean().optional(),
  submittedAt: z.string().nullable().optional(),
  csv: z.string().nullable().optional(),
  retryCount: z.number().optional(),
  lastError: z.string().nullable().optional(),
  sandbox: z.boolean().optional(),
  aeatResponse: z.string().optional(),
  qrUrl: z.string().optional(),
}).passthrough();

export const ticketbaiStatusOutput = z.object({
  invoiceId: z.string(),
  lastSubmissionAt: z.string().optional(),
  hash: z.string().optional(),
  status: z.enum(["success", "pending", "failed"]).optional(),
  aeatResponse: z.string().optional(),
  qrUrl: z.string().optional(),
  province: z.enum(["araba", "bizkaia", "gipuzkoa"]).optional(),
}).passthrough();

/* --- Time entry item schemas ----------------------------------------------- */

export const timeEntryItemOutput = z.object({
  id: z.string(),
  userId: z.string().optional(),
  projectId: z.string().optional(),
  hours: z.number(),
  description: z.string().optional(),
  billable: z.boolean().optional(),
  date: z.string().optional(),
  status: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

/* --- Recurring invoice item schemas ---------------------------------------- */

export const recurringInvoiceItemOutput = z.object({
  id: z.string(),
  templateName: z.string().optional(),
  frequency: z.string().optional(),
  nextRun: z.string().optional(),
  recipient: z.string().optional(),
  lineItems: z.array(z.object({
    description: z.string(),
    quantity: z.number(),
    unitPrice: z.number(),
  })).optional(),
  status: z.enum(["active", "paused"]).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

/**
 * Schema for the MIME-discriminated `get_invoice_einvoice` artifact.
 *
 * Stored UBL/Facturae artifacts return strict UTF-8 `xml`; Factur-X artifacts
 * return PDF bytes as `base64`. Identity, MIME and byte size are always present.
 */
export const einvoiceResultOutput = z.object({
  id: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  xml: z.string().optional(),
  base64: z.string().optional(),
  filename: z.string().optional(),
}).passthrough().refine(
  (value) => (typeof value.xml === "string") !== (typeof value.base64 === "string"),
  { message: "Exactly one of xml or base64 is required" },
);

/**
 * Schema for `get_invoice_pdf` results (#1393 — content-type-aware).
 *
 * The backend serves raw `application/pdf` bytes. MCP `structuredContent` is
 * JSON-only, so callers receive bounded base64 plus request identity and size.
 */
export const pdfResultOutput = z.object({
  id: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  base64: z.string(),
  filename: z.string().optional(),
}).passthrough();

/** Headless issuance: the fiscal number is committed; authority acceptance is not implied. */
export const invoiceIssueResultOutput = z.object({
  id: z.string(),
  documentNumber: z.string(),
  status: z.literal("sent"),
  seriesId: z.string().nullable().optional(),
  issueDate: z.string().nullable().optional(),
  clientId: z.string().nullable().optional(),
  clientName: z.string().nullable().optional(),
  currency: z.string().nullable().optional(),
  total: z.number().finite().nullable().optional(),
  fiscal: z.object({ verifactuStatusUrl: z.url() }).strict(),
  _demo: z.literal(true).optional(),
  _demoNotice: z.string().optional(),
}).strict();

/** Unpaginated server-ranked reconciliation suggestions; no matching action. */
export const bankTransactionSuggestionsOutput = z.object({
  transactionId: z.string(),
  limit: z.number().int().min(1).max(10),
  suggestions: z.array(z.object({
    documentId: z.string(),
    documentType: z.enum(["invoice", "expense"]),
    score: z.number().int().min(0).max(100),
    confidence: z.number().int().min(0).max(100),
    suggested: z.boolean(),
    amountDiff: z.number().finite().nonnegative(),
    dateDiff: z.number().finite().nonnegative(),
    reasons: z.array(z.string()),
    breakdown: z.array(z.object({
      signal: z.enum(["amount", "date", "reference", "counterparty"]),
      points: z.number().int().nonnegative(),
      similarity: z.number().min(0).max(1),
      reason: z.string(),
    }).strict()),
  }).strict()).max(10),
  _demo: z.literal(true).optional(),
  _demoNotice: z.string().optional(),
}).strict();

/** GET /series returns configuration, without total/limit/offset. */
export const invoiceSeriesListOutput = z.object({
  data: z.array(z.object({
    id: z.string(),
    name: z.string(),
    pattern: z.string().nullable(),
    prefix: z.string().nullable(),
    purpose: z.enum(["ordinary", "rectificativa"]),
    documentFamily: z.enum(["complete", "simplified"]).nullable(),
  }).strict()),
  _demo: z.literal(true).optional(),
  _demoNotice: z.string().optional(),
}).strict();

/* --- Time summary schema --------------------------------------------------- */

const timeSummaryGroupItemSchema = z.object({
  key: z.string().describe("Group key (userId, projectId, or date)"),
  label: z.string().optional(),
  totalHours: z.number(),
  billableHours: z.number(),
  nonBillableHours: z.number(),
  estimatedCostEur: z.number().optional(),
});

export const timeSummaryOutput = z.object({
  from: z.string(),
  to: z.string(),
  totalHours: z.number(),
  billableHours: z.number(),
  nonBillableHours: z.number(),
  estimatedCostEur: z.number().optional(),
  groups: z.array(timeSummaryGroupItemSchema).optional(),
}).passthrough();

/* --- Team member item schema ----------------------------------------------- */

export const teamMemberItemOutput = z.object({
  id: z.string(),
  name: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  // Frihet-ERP functions/src/publicApi.ts team listing: invitation rows whose
  // stored role is not assignable are rendered with `role: null` and
  // `status: 'invalid'`; past-expiry invitations surface as `expired`.
  role: z.enum(["owner", "admin", "editor", "accountant", "viewer"]).nullable().optional(),
  status: z.enum(["active", "pending", "expired", "invalid"]).optional(),
  invitedAt: z.string().nullable().optional(),
  joinedAt: z.string().nullable().optional(),
  createdAt: z.string().nullable().optional(),
  updatedAt: z.string().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
}).passthrough();

/* --- Gestoria item schemas ------------------------------------------------- */

/**
 * Gestoria message — single message in a contextual thread attached to a
 * document request, filing item, or fiscal obligation. Used by both gestor
 * and client; `senderRole` distinguishes them.
 */
export const gestoriaMessageItemOutput = z.object({
  id: z.string(),
  parentType: z.enum(["documentRequest", "filingItem", "obligation"]).optional(),
  parentId: z.string().optional(),
  senderUid: z.string().optional(),
  senderRole: z.enum(["gestor", "client"]).optional(),
  body: z.string(),
  createdAt: z.string().optional(),
  readAt: z.string().optional(),
}).passthrough();

/** Result of `gestoria_message_send` — message metadata + per-side unread counts. */
export const gestoriaMessageSendResultOutput = z.object({
  messageId: z.string(),
  createdAt: z.string().optional(),
  unreadCounts: z.object({
    gestor: z.number().int().nonnegative().optional(),
    client: z.number().int().nonnegative().optional(),
  }).passthrough().optional(),
}).passthrough();

/**
 * Document request template — reusable template gestores can bulk-send to N
 * client workspaces in one call.
 */
export const gestoriaTemplateItemOutput = z.object({
  id: z.string(),
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  dueDateOffsetDays: z.number().int().optional(),
  attachmentRequired: z.boolean().optional(),
  variables: z.array(z.object({
    key: z.string(),
    label: z.string().optional(),
    defaultValue: z.string().optional(),
  }).passthrough()).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

/** Result of `gestoria_template_create` — minimal handle for chaining. */
export const gestoriaTemplateCreateResultOutput = z.object({
  templateId: z.string(),
}).passthrough();

/**
 * Result of `gestoria_template_bulk_send` — per-client outcome summary.
 * Mirrors callable `gestoriaBulkSendRequests` shape (Frihet-ERP PR #383).
 */
export const gestoriaBulkSendResultOutput = z.object({
  success: z.number().int().nonnegative(),
  failed: z.array(z.object({
    clientWorkspaceId: z.string(),
    reason: z.string().optional(),
  }).passthrough()),
  totalDuration: z.number().int().nonnegative().optional().describe("Wall-clock duration in ms"),
}).passthrough();

/**
 * Cross-client aging report — totals per overdue bucket + per-workspace
 * breakdown + top-N overdue invoices. Returned by `gestoria_aging_consolidated`.
 */
export const gestoriaAgingConsolidatedOutput = z.object({
  totals: z.object({
    current: z.number().nonnegative(),
    "30_60": z.number().nonnegative(),
    "60_90": z.number().nonnegative(),
    "90_plus": z.number().nonnegative(),
  }).passthrough(),
  byWorkspace: z.array(z.object({
    workspaceId: z.string(),
    workspaceName: z.string().optional(),
    current: z.number().nonnegative().optional(),
    "30_60": z.number().nonnegative().optional(),
    "60_90": z.number().nonnegative().optional(),
    "90_plus": z.number().nonnegative().optional(),
    total: z.number().nonnegative().optional(),
  }).passthrough()),
  topOverdue: z.array(z.object({
    invoiceId: z.string(),
    workspaceId: z.string().optional(),
    clientName: z.string().optional(),
    amountDue: z.number().optional(),
    daysOverdue: z.number().int().optional(),
    dueDate: z.string().optional(),
  }).passthrough()),
  generatedAt: z.string().optional(),
}).passthrough();

/* --- D4-B: HR / Webhook test / Payroll / Permissions / Period close ---
 * Onboarding (onboarding_status, onboarding_persona_set) was withdrawn via
 * issue #124 because Frihet-ERP has no /v1/onboarding/* family. The schemas
 * lived here previously; the registration in register-all.ts and the file
 * src/tools/onboarding.ts are also gone. If a future Frihet-ERP release
 * ships the family, restore src/tools/onboarding.ts, re-add the export
 * symbols here, and re-import them in register-all.ts. */

/** Leave/PTO request — backend `/v1/leaves`. */
export const leaveRequestItemOutput = z.object({
  id: z.string(),
  employeeId: z.string().optional(),
  type: z.string().optional().describe("Leave type slug (vacation, sick, personal, etc.)"),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  durationDays: z.number().optional(),
  status: z.enum(["pending", "approved", "rejected", "cancelled"]).optional(),
  reason: z.string().optional(),
  decisionReason: z.string().optional(),
  decidedAt: z.string().optional(),
  decidedBy: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

/** Attendance / time-entry record — backend `/v1/time-entries`. */
export const attendanceEntryItemOutput = z.object({
  id: z.string(),
  employeeId: z.string().optional(),
  clockInAt: z.string().optional(),
  clockOutAt: z.string().optional(),
  durationMinutes: z.number().optional(),
  mood: z.string().optional(),
  location: z.string().optional(),
  status: z.enum(["open", "closed"]).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

/** Exact ERP DTO for `GET /v1/time-entries/overtime`. */
export const overtimeReportOutput = z.object({
  period: z.string().regex(/^\d{4}(-(0[1-9]|1[0-2]))?$/),
  employeeId: z.string().nullable(),
  recordCount: z.number().int().nonnegative(),
  dailyOvertime: z.array(z.object({
    date: z.string(),
    minutes: z.number().nonnegative(),
    exceedsDaily: z.boolean(),
  })),
  weeklyOvertime: z.array(z.object({
    weekStart: z.string(),
    totalMinutes: z.number().nonnegative(),
    overtimeMinutes: z.number().nonnegative(),
  })),
  monthlyTotal: z.object({
    workedMinutes: z.number().nonnegative(),
    overtimeMinutes: z.number().nonnegative(),
    regularMinutes: z.number().nonnegative(),
  }),
  annualOvertimeHours: z.number().nonnegative(),
  alerts: z.array(z.object({
    type: z.enum(["daily_exceeded", "weekly_exceeded", "annual_approaching", "annual_exceeded", "missing_break"]),
    severity: z.enum(["warning", "critical"]),
    message: z.string(),
    date: z.string(),
  })),
  data: z.never().optional(),
  meta: z.never().optional(),
  totalRegularHours: z.never().optional(),
  totalOvertimeHours: z.never().optional(),
  estimatedCostEur: z.never().optional(),
  byEmployee: z.never().optional(),
  generatedAt: z.never().optional(),
}).passthrough();

/** Anomaly detection record — backend `/v1/anomalies`. */
export const anomalyItemOutput = z.object({
  id: z.string(),
  type: z.string().optional().describe("Anomaly type slug (e.g. duplicate_clock_in, overtime_spike)"),
  severity: z.enum(["low", "medium", "high", "critical"]).optional(),
  subjectId: z.string().optional().describe("Related entity ID (employee, transaction, invoice)"),
  description: z.string().optional(),
  detectedAt: z.string().optional(),
  resolvedAt: z.string().optional(),
  status: z.enum(["open", "acknowledged", "resolved", "dismissed"]).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

/** Webhook test result — backend `/v1/webhooks/:id/test`. */
export const webhookTestResultOutput = z.object({
  webhookId: z.string(),
  delivered: z.boolean(),
  statusCode: z.number().int().optional(),
  responseTimeMs: z.number().int().optional(),
  eventType: z.string().optional(),
  attemptedAt: z.string().optional(),
  error: z.string().optional(),
}).passthrough();

/** Exact normalized dataset DTO from `GET /v1/payroll/prep/export`. */
export const payrollExportOutput = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  format: z.enum(["a3", "contasol", "sage", "siltra"]),
  employees: z.array(z.object({
    id: z.string(),
    name: z.string(),
    nss: z.string(),
    irpfPct: z.number(),
    salaryGrossAnnual: z.number(),
    convenioColectivo: z.string().nullable(),
    categoriaProfesional: z.string().nullable(),
    prorrateoPagasExtras: z.boolean().nullable(),
    formaPago: z.enum(["transferencia", "efectivo", "cheque"]),
    iban: z.string().nullable(),
  })),
  summary: z.object({
    exportedCount: z.number().int().nonnegative(),
    skippedNotReady: z.number().int().nonnegative(),
    totalGrossAnnual: z.number(),
  }),
  data: z.never().optional(),
  meta: z.never().optional(),
  fileUrl: z.never().optional(),
  filename: z.never().optional(),
  rowCount: z.never().optional(),
  generatedAt: z.never().optional(),
}).passthrough();

/** Exact readiness DTO from `GET /v1/payroll/prep/employees`. */
export const payrollChecklistOutput = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  employees: z.array(z.object({
    id: z.string(),
    name: z.string(),
    status: z.enum(["active", "onLeave"]),
    hasPayrollProfile: z.boolean(),
    ready: z.boolean(),
    missingFields: z.array(z.enum(["nss", "irpfPct", "salaryGrossAnnual", "formaPago", "iban"])),
    reviewedForMonth: z.string().nullable(),
    reviewedThisMonth: z.boolean(),
    reviewedAt: z.string().nullable(),
  })),
  summary: z.object({
    total: z.number().int().nonnegative(),
    ready: z.number().int().nonnegative(),
    notReady: z.number().int().nonnegative(),
    reviewedThisMonth: z.number().int().nonnegative(),
  }),
  data: z.never().optional(),
  meta: z.never().optional(),
  totalEmployees: z.never().optional(),
  readyEmployees: z.never().optional(),
  missingEmployees: z.never().optional(),
  generatedAt: z.never().optional(),
}).passthrough();

const rbacRoleOutput = z.enum(["owner", "admin", "manager", "sales", "accountant", "employee", "viewer"]);
const rbacResourceOutput = z.enum([
  "workspace", "invoices", "quotes", "expenses", "clients", "products", "accounting",
  "people", "payroll", "integrations", "banking", "settings", "audit_log", "billing",
]);
const rbacActionOutput = z.enum(["read", "create", "update", "delete", "bulk_delete", "export"]);
const rbacActionsOutput = z.array(rbacActionOutput);
// Matrix rows intentionally omit denied resources. Keep every known resource
// explicit and optional so sparse backend rows validate consistently.
const rbacResourceGrantsOutput = z.object({
  workspace: rbacActionsOutput.optional(),
  invoices: rbacActionsOutput.optional(),
  quotes: rbacActionsOutput.optional(),
  expenses: rbacActionsOutput.optional(),
  clients: rbacActionsOutput.optional(),
  products: rbacActionsOutput.optional(),
  accounting: rbacActionsOutput.optional(),
  people: rbacActionsOutput.optional(),
  payroll: rbacActionsOutput.optional(),
  integrations: rbacActionsOutput.optional(),
  banking: rbacActionsOutput.optional(),
  settings: rbacActionsOutput.optional(),
  audit_log: rbacActionsOutput.optional(),
  billing: rbacActionsOutput.optional(),
}).strict();
const rbacMatrixOutput = z.object({
  owner: rbacResourceGrantsOutput,
  admin: rbacResourceGrantsOutput,
  manager: rbacResourceGrantsOutput,
  sales: rbacResourceGrantsOutput,
  accountant: rbacResourceGrantsOutput,
  employee: rbacResourceGrantsOutput,
  viewer: rbacResourceGrantsOutput,
}).strict();

/**
 * Documented RBAC-model snapshot — backend `/v1/permissions/matrix`.
 * This is not an exhaustive report of runtime authorization or Firestore rules.
 */
export const permissionsMatrixOutput = z.object({
  roles: z.array(rbacRoleOutput).describe("Role names represented by this documented RBAC model"),
  resources: z.array(rbacResourceOutput).describe("Resource names represented by this documented RBAC model"),
  actions: z.array(rbacActionOutput).describe("Action names represented by this documented RBAC model"),
  legacyAliases: z.record(z.string(), rbacRoleOutput).describe("Legacy role name to canonical RBAC-model role"),
  matrix: rbacMatrixOutput
    .describe("Documented role/resource/action grants; not a runtime authorization guarantee"),
  source: z.string().describe("Backend explanation of the model's source and limitations"),
}).passthrough();

/**
 * Caller's RBAC-model row and API-key scope state — backend `/v1/permissions/me`.
 * Known denials are intentionally non-exhaustive; a backend 403 is authoritative.
 */
export const permissionsMeOutput = z.object({
  role: rbacRoleOutput.describe("Backwards-compatible RBAC-model role"),
  isOwner: z.boolean().describe("Backwards-compatible RBAC-model owner flag"),
  resources: rbacResourceGrantsOutput.describe("Backwards-compatible RBAC-model resource grants"),
  scopes: z.array(z.string()).describe("Backwards-compatible RBAC capabilities; not API-key scopes"),
  legacyFieldSemantics: z.object({
    resources: z.literal("rbacResources"),
    scopes: z.literal("rbacCapabilities"),
  }).describe("Explicit meaning of the backwards-compatible resources/scopes fields"),
  rbac: z.object({
    role: rbacRoleOutput,
    isOwner: z.boolean(),
    resources: rbacResourceGrantsOutput,
    capabilities: z.array(z.string()),
  }).describe("Documented RBAC-model view; not an exhaustive authorization prediction"),
  apiKeyScopes: z.array(z.string()).describe("Actual scopes stored for this API key"),
  apiKeyUnrestricted: z.boolean().describe("Whether empty/absent stored scopes use unrestricted-key semantics"),
  denied: z.object({
    einvoice: z.boolean(),
  }).describe("Known API-key-scope denials only"),
  deniedSemantics: z.string().describe("Backend limitation statement for denied"),
  notIncluded: z.array(z.enum(["featureFlags", "deployedEndpoints"]))
    .describe("Authorization surfaces this endpoint cannot truthfully report"),
}).passthrough();

/** Legacy demo/write result retained for period_close and period_reopen only. */
export const periodStatusOutput = z.object({
  id: z.string(),
  type: z.enum(["monthly", "quarterly"]).optional(),
  status: z.enum(["open", "closing", "closed", "reopened"]).optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  closedAt: z.string().optional(),
  closedBy: z.string().optional(),
  reopenedAt: z.string().optional(),
  reopenReason: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();

/** Exact ERP DTO for `GET /v1/periods/current` and `GET /v1/periods/YYYY`. */
export const currentPeriodOutput = z.object({
  fiscalYear: z.string().regex(/^\d{4}$/),
  fiscalYearStart: z.string().regex(/^\d{2}-\d{2}$/),
  status: z.enum(["open", "closed"]),
  dateRange: z.object({
    from: z.string(),
    to: z.string(),
  }),
  closing: z.object({
    status: z.string(),
    closedAt: z.string().nullable(),
    netIncome: z.number().nullable(),
    totalIncome: z.number().nullable(),
    totalExpenses: z.number().nullable(),
    journalEntries: z.number().nullable(),
  }).nullable(),
  data: z.never().optional(),
  meta: z.never().optional(),
  id: z.never().optional(),
  type: z.never().optional(),
  startDate: z.never().optional(),
  endDate: z.never().optional(),
  closedAt: z.never().optional(),
  closedBy: z.never().optional(),
  reopenedAt: z.never().optional(),
  reopenReason: z.never().optional(),
  generatedAt: z.never().optional(),
}).passthrough();

/* ------------------------------------------------------------------ */
/*  Tool execution wrapper with logging + metrics                      */
/* ------------------------------------------------------------------ */

/** Return type of a tool handler — index signature required by MCP SDK */
interface ToolResult {
  [x: string]: unknown;
  content: AnnotatedTextContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/** Mark a local confirmation refusal without parsing or exposing provider text. */
export function confirmationRequiredError(message: string): ToolResult {
  return {
    content: [{ type: "text", text: message, annotations: ERROR_CONTENT_ANNOTATIONS }],
    isError: true,
    _meta: { "io.frihet/confirmationRequired": true },
  };
}

/**
 * Wraps a tool handler to automatically log execution time, success/failure,
 * and record metrics. Catches errors and routes them through handleToolError.
 *
 * Usage in tool registration files:
 * ```ts
 * async ({ id }) => withToolLogging("get_invoice", async () => {
 *   const result = await client.getInvoice(id);
 *   return { content: [getContent(formatRecord("Invoice", result))], structuredContent: result };
 * })
 * ```
 */
export async function withToolLogging(
  toolName: string,
  fn: () => Promise<ToolResult>,
): Promise<ToolResult> {
  const startTime = Date.now();
  try {
    const result = await fn();
    const durationMs = Math.round(Date.now() - startTime);
    logToolCall(toolName, startTime, true);
    recordToolCall(toolName, durationMs, true);
    return result;
  } catch (error) {
    const durationMs = Math.round(Date.now() - startTime);
    const errorForLog = isFrihetApiError(error) && error.statusCode === 403
      ? Object.assign(new Error("Forbidden"), { statusCode: 403, errorCode: "forbidden" })
      : error instanceof Error
        ? error as Error & { statusCode?: number; errorCode?: string }
        : new Error(String(error));
    logToolCall(toolName, startTime, false, errorForLog);
    recordToolCall(toolName, durationMs, false);
    return handleToolError(error, toolName);
  }
}
