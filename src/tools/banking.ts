/**
 * Banking tools for the Frihet MCP server — Wave 6 plus read-only rankings (6 tools).
 *
 * Tools:
 *   1. list_bank_accounts  — list connected bank accounts per workspace
 *   2. get_bank_account    — get single account with balance + last sync
 *   3. list_transactions   — list bank transactions (filter: account, dateRange, status, category)
 *   4. categorize_transaction — apply category to a transaction (manual classification)
 *   5. match_transaction_to_invoice — link transaction to invoice/expense (reconciliation)
 *   6. get_banking_transaction_suggestions — read ranked reconciliation candidates
 *
 * REST surface: /v1/banking/accounts, /v1/banking/transactions
 *
 * NOTE: ERP backend endpoints /v1/banking/* are LIVE in Frihet-ERP (#848):
 * accounts list/get, transactions list/suggestions/categorize/match. Tools are wired and
 * hit the shipped server actions. Client contract smoke:
 * src/__tests__/banking-client-contract.test.ts.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import type { IFrihetClient } from "../client-interface.js";
import {
  withToolLogging,
  confirmationRequiredError,
  formatPaginatedResponse,
  formatRecord,
  listContent,
  getContent,
  mutateContent,
  READ_ONLY_ANNOTATIONS,
  UPDATE_ANNOTATIONS,
  paginatedOutput,
  bankAccountItemOutput,
  bankTransactionItemOutput,
  bankTransactionSuggestionsOutput,
  cursorUnsupportedResult,
} from "./shared.js";
import { pageForTool, statusUnsupportedResult, transactionForTool, withoutEmpty } from "../stored-records.js";

/** Keep the documented `ibanLast4`; never pass the full IBAN or account number. */
function maskBankAccount(account: Record<string, unknown>): Record<string, unknown> {
  const { iban, accountNumber, ...rest } = account;
  const source = typeof iban === "string" ? iban : typeof accountNumber === "string" ? accountNumber : undefined;
  if (typeof rest.ibanLast4 === "string" || source === undefined) return rest;
  return { ...rest, ibanLast4: source.replace(/[^A-Za-z0-9]/gu, "").slice(-4) };
}

export function registerBankingTools(server: McpServer, client: IFrihetClient): void {
  // -- list_bank_accounts --

  server.registerTool(
    "list_bank_accounts",
    {
      title: "List Bank Accounts",
      description:
        "List all connected bank accounts for the workspace. " +
        "Returns alias, IBAN (last 4 digits only for security), currency, balance, and last sync timestamp. " +
        "/ Lista todas las cuentas bancarias conectadas al espacio de trabajo. " +
        "Devuelve alias, IBAN (solo ultimos 4 digitos por seguridad), divisa, saldo y ultima sincronizacion.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe("Max results (1-100) / Resultados maximos"),
        offset: z.number().int().min(0).optional().describe("Offset / Desplazamiento"),
      },
      outputSchema: paginatedOutput(bankAccountItemOutput),
    },
    async ({ limit, offset }) => withToolLogging("list_bank_accounts", async () => {
      const raw = await client.listBankAccounts({ limit, offset });
      const result = { ...raw, data: raw.data.map((row) => maskBankAccount(withoutEmpty(row))) };
      return {
        content: [listContent(formatPaginatedResponse("bank_accounts", result))],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- get_bank_account --

  server.registerTool(
    "get_bank_account",
    {
      title: "Get Bank Account",
      description:
        "Get a single connected bank account by ID. " +
        "Returns alias, IBAN (last 4 digits), currency, current balance, and last sync timestamp. " +
        "/ Obtiene una cuenta bancaria conectada por su ID. " +
        "Devuelve alias, IBAN (ultimos 4 digitos), divisa, saldo actual y ultima sincronizacion.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        id: z.string().describe("Bank account ID / ID de la cuenta bancaria"),
      },
      outputSchema: bankAccountItemOutput,
    },
    async ({ id }) => withToolLogging("get_bank_account", async () => {
      const result = maskBankAccount(withoutEmpty(await client.getBankAccount(id)));
      return {
        content: [getContent(formatRecord("Bank Account", result))],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- list_transactions --

  server.registerTool(
    "list_transactions",
    {
      title: "List Bank Transactions",
      description:
        "List bank transactions with optional filters. " +
        "Filter by account, date range, status (pending/posted/excluded), or category. " +
        "Useful for reconciliation, expense matching, and cash flow analysis. " +
        "/ Lista movimientos bancarios con filtros opcionales. " +
        "Filtra por cuenta, rango de fechas, estado (pendiente/contabilizado/excluido) o categoria. " +
        "Util para conciliacion, asignacion de gastos y analisis de flujo de caja.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        accountId: z.string().optional().describe("Filter by bank account ID / Filtrar por ID de cuenta"),
        from: z.string().optional().describe("Start date ISO 8601 (YYYY-MM-DD) / Fecha inicio"),
        to: z.string().optional().describe("End date ISO 8601 (YYYY-MM-DD) / Fecha fin"),
        status: z
          .enum(["pending", "posted", "excluded"])
          .optional()
          .describe("Filter by transaction status / Filtrar por estado"),
        category: z.string().optional().describe("Filter by category slug / Filtrar por categoria"),
        limit: z.number().int().min(1).max(100).optional().describe("Max results (1-100) / Resultados maximos"),
        offset: z.number().int().min(0).optional().describe("Offset / Desplazamiento"),
        after: z.string().optional().describe("Cursor for cursor-based pagination / Cursor para paginacion"),
      },
      outputSchema: paginatedOutput(bankTransactionItemOutput),
    },
    async ({ accountId, from, to, status, category, limit, offset, after }) =>
      withToolLogging("list_transactions", async () => {
        if (after?.trim()) return cursorUnsupportedResult();
        // The API compares with the stored word ("raw", "recognized", "matched", "categorized"), and an imported row often has
        // none: no filter finds every pending row, and these two words would find no row at all.
        if (status === "pending" || status === "posted") return statusUnsupportedResult();
        const result = pageForTool(await client.listTransactions({ accountId, from, to, status, category, limit, offset }), transactionForTool);
        return {
          content: [listContent(formatPaginatedResponse("transactions", result))],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      }),
  );

  server.registerTool(
    "get_banking_transaction_suggestions",
    {
      title: "Get Banking Transaction Suggestions",
      description:
        "Read server-ranked invoice and expense reconciliation candidates with scores, reasons and signal breakdown. " +
        "Read scope; limit 1-10, default 5. Does not match documents or change reconciliation records. " +
        "/ Lee candidatos de conciliacion ordenados por el servidor con puntuacion, motivos y desglose. " +
        "Permiso de lectura; limite 1-10, por defecto 5. No vincula documentos ni modifica la conciliacion.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z.object({
        transactionId: z.string().trim().min(1).max(1500).regex(/^(?!__)(?!\.{1,2}$)[^/\u0000]+$/)
          .describe("Bank transaction ID / ID del movimiento bancario"),
        limit: z.number().int().min(1).max(10).optional().describe("Max candidates (default 5) / Candidatos maximos (por defecto 5)"),
      }).strict(),
      outputSchema: bankTransactionSuggestionsOutput,
    },
    async ({ transactionId, limit }) => withToolLogging("get_banking_transaction_suggestions", async () => {
      const result = await client.getBankingTransactionSuggestions(transactionId, { limit });
      if (result.transactionId !== transactionId) {
        throw new Error("Suggestions response does not match the requested bank transaction");
      }
      return {
        content: [getContent(formatRecord("Reconciliation suggestions (read-only)", result as unknown as Record<string, unknown>))],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- categorize_transaction --

  server.registerTool(
    "categorize_transaction",
    {
      title: "Categorize Transaction",
      description:
        "Apply a category to a bank transaction for manual classification. " +
        "Categories map to expense categories for tax deduction tracking. " +
        "Example: id='tx_abc', category='supplies', notes='Office paper Q1' " +
        "/ Asigna una categoria a un movimiento bancario. " +
        "Las categorias se mapean a categorias de gastos para el control de deducciones fiscales.",
      annotations: UPDATE_ANNOTATIONS,
      inputSchema: {
        id: z.string().describe("Transaction ID / ID del movimiento"),
        category: z.string().describe("Category slug (e.g. 'supplies', 'travel', 'software') / Categoria"),
        notes: z.string().optional().describe("Optional notes for this classification / Notas opcionales"),
      },
      outputSchema: bankTransactionItemOutput,
    },
    async ({ id, category, notes }) => withToolLogging("categorize_transaction", async () => {
      const result = transactionForTool(await client.categorizeTransaction(id, { category, notes }));
      return {
        content: [mutateContent(formatRecord("Transaction categorized", result))],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
  );

  // -- match_transaction_to_invoice --

  server.registerTool(
    "match_transaction_to_invoice",
    {
      title: "Match Transaction to Invoice",
      description:
        "TRUST AREA — RECONCILIATION. Link a bank transaction to an invoice or expense document. " +
        "This affects fiscal reconciliation records. Requires confirm=true to proceed. " +
        "Idempotent: re-matching to same document is a no-op. " +
        "Example: transactionId='tx_abc', documentId='inv_xyz', documentType='invoice', confirm=true " +
        "/ AREA DE CONFIANZA — CONCILIACION. Vincula un movimiento bancario a una factura o gasto. " +
        "Afecta registros de conciliacion fiscal. Requiere confirm=true para ejecutar.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        transactionId: z.string().describe("Bank transaction ID / ID del movimiento bancario"),
        documentId: z.string().describe("Invoice or expense ID to link / ID de la factura o gasto a vincular"),
        documentType: z
          .enum(["invoice", "expense"])
          .describe("Type of document being matched / Tipo de documento"),
        confirm: z
          .boolean()
          .describe("Must be true to confirm fiscal reconciliation / Debe ser true para confirmar conciliacion fiscal"),
        notes: z.string().optional().describe("Optional reconciliation notes / Notas de conciliacion opcionales"),
      },
      outputSchema: bankTransactionItemOutput,
    },
    async ({ transactionId, documentId, documentType, confirm, notes }) =>
      withToolLogging("match_transaction_to_invoice", async () => {
        if (!confirm) {
          return confirmationRequiredError(
            "Error: confirm=true is required to perform fiscal reconciliation. " +
            "This action links a bank transaction to a fiscal document and cannot be undone easily. " +
            "Set confirm=true when you are certain about the match. / " +
            "Se requiere confirm=true para realizar la conciliacion fiscal.",
          );
        }
        const result = transactionForTool(await client.matchTransactionToDocument(transactionId, { documentId, documentType, notes }));
        return {
          content: [mutateContent(formatRecord("Transaction matched", result))],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      }),
  );
}
