/**
 * Shared interface for the Frihet ERP API client.
 *
 * Both the local (Node.js) and remote (Cloudflare Workers) FrihetClient
 * classes satisfy this interface via structural typing. Tool registration
 * functions depend on this interface so they can work with either client.
 */

import type {
  BankTransactionSuggestions,
  CreateWebhookInput,
  CreateWebhookResult,
  PaginatedResponse,
  UpdateWebhookInput,
  Webhook,
} from "./types.js";

export interface IFrihetClient {
  // Invoices
  listInvoices(params?: { limit?: number; offset?: number; after?: string; fields?: string; status?: string; from?: string; to?: string; clientId?: string; seriesId?: string }): Promise<PaginatedResponse<Record<string, unknown>>>;
  getInvoice(id: string): Promise<Record<string, unknown>>;
  createInvoice(data: Record<string, unknown>, idempotencyKey?: string): Promise<Record<string, unknown>>;
  updateInvoice(id: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  /**
   * Resolves to the soft-cancel payload when the backend answered 200 (non-draft
   * invoice CANCELLED, not destroyed — VeriFactu hash chain), or void/undefined
   * when it answered 204 (draft really removed). See `FrihetClient.deleteInvoice`.
   */
  deleteInvoice(id: string): Promise<Record<string, unknown> | void>;
  searchInvoices(query: string, params?: { limit?: number; offset?: number; after?: string; fields?: string; status?: string; from?: string; to?: string }): Promise<PaginatedResponse<Record<string, unknown>>>;

  // Expenses
  listExpenses(params?: { limit?: number; offset?: number; after?: string; fields?: string; from?: string; to?: string; vendorId?: string; category?: string }): Promise<PaginatedResponse<Record<string, unknown>>>;
  getExpense(id: string): Promise<Record<string, unknown>>;
  createExpense(data: Record<string, unknown>): Promise<Record<string, unknown>>;
  updateExpense(id: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  deleteExpense(id: string): Promise<void>;

  // Clients
  listClients(params?: { limit?: number; offset?: number; after?: string; fields?: string; q?: string; stage?: string }): Promise<PaginatedResponse<Record<string, unknown>>>;
  getClient(id: string): Promise<Record<string, unknown>>;
  createClient(data: Record<string, unknown>): Promise<Record<string, unknown>>;
  updateClient(id: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  deleteClient(id: string): Promise<void>;

  // Products
  listProducts(params?: { limit?: number; offset?: number; after?: string; fields?: string; q?: string; isActive?: boolean }): Promise<PaginatedResponse<Record<string, unknown>>>;
  getProduct(id: string): Promise<Record<string, unknown>>;
  createProduct(data: Record<string, unknown>): Promise<Record<string, unknown>>;
  updateProduct(id: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  deleteProduct(id: string): Promise<void>;

  // Quotes
  listQuotes(params?: { limit?: number; offset?: number; after?: string; fields?: string; status?: string; from?: string; to?: string; clientId?: string; seriesId?: string }): Promise<PaginatedResponse<Record<string, unknown>>>;
  getQuote(id: string): Promise<Record<string, unknown>>;
  createQuote(data: Record<string, unknown>): Promise<Record<string, unknown>>;
  updateQuote(id: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Same 200-cancel / 204-destroy contract as {@link IFrihetClient.deleteInvoice}. */
  deleteQuote(id: string): Promise<Record<string, unknown> | void>;

  // Vendors
  listVendors(params?: { q?: string; limit?: number; offset?: number; after?: string; fields?: string }): Promise<PaginatedResponse<Record<string, unknown>>>;
  getVendor(id: string): Promise<Record<string, unknown>>;
  createVendor(data: Record<string, unknown>): Promise<Record<string, unknown>>;
  updateVendor(id: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  deleteVendor(id: string): Promise<void>;

  // Purchase orders (ADR 0027 S2, server-owned lifecycle) — read-only surface.
  // Write tools (create draft, send, confirm, cancel, receive, reverse-receipt,
  // bill) are NOT exposed by the MCP server.
  listPurchaseOrders(params?: { status?: string; vendorId?: string; limit?: number; offset?: number }): Promise<PaginatedResponse<Record<string, unknown>>>;
  getPurchaseOrder(id: string): Promise<Record<string, unknown>>;

  // Invoice actions
  getInvoicePaymentLink(id: string): Promise<import("./invoice-payment-link.js").UpstreamInvoicePaymentLinkResponse>;
  issueInvoice(id: string, idempotencyKey?: string): Promise<Record<string, unknown>>;
  listSeries(): Promise<{ data: Record<string, unknown>[]; _demo?: true; _demoNotice?: string }>;
  sendInvoice(id: string, to?: string): Promise<Record<string, unknown>>;
  markInvoicePaid(id: string, paidDate?: string): Promise<Record<string, unknown>>;
  // #1393: bounded, content-type-aware document responses. Invoice PDFs and
  // Factur-X are base64; XML is strict UTF-8 text. Request identity is echoed.
  getInvoicePdf(id: string): Promise<import("./client.js").BinaryDocument>;
  getInvoiceEInvoice(invoiceId: string): Promise<import("./client.js").EInvoiceDocument>;
  createCreditNote(invoiceId: string, data: { reason: string; reasonDescription?: string; fullCredit?: boolean; issueDate?: string }, idempotencyKey?: string): Promise<Record<string, unknown>>;
  applyLateFee(invoiceId: string, data?: { amount?: number; daysOverdue?: number }): Promise<any>;

  // Quote actions
  getQuotePdf(id: string): Promise<import("./client.js").BinaryDocument>;
  sendQuote(id: string, to?: string): Promise<Record<string, unknown>>;

  // Webhooks
  listWebhooks(): Promise<{
    data: Webhook[];
    total: number;
    _demo?: true;
    _demoNotice?: string;
  }>;
  getWebhook(id: string): Promise<Webhook>;
  createWebhook(data: CreateWebhookInput): Promise<CreateWebhookResult>;
  updateWebhook(id: string, data: UpdateWebhookInput): Promise<Webhook>;
  deleteWebhook(id: string): Promise<void>;

  // Cross-resource search (/v1/search/global) — read-only fan-out across
  // invoices / expenses / vendors / clients / products, all workspace-scoped.
  // Phase 10 second-wave safe parity. No mutating counterpart; SDK does not
  // expose this convenience because it is purely read-side.
  globalSearch(params: {
    q: string;
    types?: ReadonlyArray<"invoices" | "expenses" | "vendors" | "clients" | "products">;
    limit?: number;
    offset?: number;
  }): Promise<{
    data: Record<string, unknown>[];
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
    query: string;
    types: ReadonlyArray<"invoices" | "expenses" | "vendors" | "clients" | "products">;
    truncated?: boolean;
  }>;

  // CRM: Contacts (subcollection of clients)
  listClientContacts(clientId: string, params?: { limit?: number; offset?: number }): Promise<PaginatedResponse<Record<string, unknown>>>;
  createClientContact(clientId: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  deleteClientContact(clientId: string, contactId: string): Promise<void>;

  // CRM: Activities (subcollection of clients)
  listClientActivities(clientId: string, params?: { limit?: number; offset?: number }): Promise<PaginatedResponse<Record<string, unknown>>>;
  logClientActivity(clientId: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;

  // CRM: Notes (subcollection of clients)
  listClientNotes(clientId: string, params?: { limit?: number; offset?: number }): Promise<PaginatedResponse<Record<string, unknown>>>;
  createClientNote(clientId: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  deleteClientNote(clientId: string, noteId: string): Promise<void>;

  // Deposits
  listDeposits(params?: { limit?: number; offset?: number; after?: string; fields?: string; from?: string; to?: string; clientId?: string; status?: string }): Promise<PaginatedResponse<Record<string, unknown>>>;
  getDeposit(id: string): Promise<Record<string, unknown>>;
  createDeposit(data: Record<string, unknown>): Promise<Record<string, unknown>>;
  updateDeposit(id: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  deleteDeposit(id: string): Promise<void>;
  applyDeposit(id: string, data?: Record<string, unknown>): Promise<Record<string, unknown>>;
  refundDeposit(id: string, data?: Record<string, unknown>): Promise<Record<string, unknown>>;

  // Intelligence endpoints
  getBusinessContext(): Promise<Record<string, unknown>>;
  getMonthlySummary(month?: string): Promise<Record<string, unknown>>;
  getQuarterlyTaxes(quarter?: string): Promise<Record<string, unknown>>;

  // E-Invoicing endpoints (CF rolling out 2026-04-21 to 2026-04-28; 404 → stub fallback)
  sendEInvoice(params: { invoiceId: string; format: string; dispatchMode: string }): Promise<{ workflowRunId: string; status: "queued"; estimatedCompletionSec: number }>;
  getEInvoiceStatus(workflowRunId: string): Promise<{ status: "queued" | "running" | "succeeded" | "failed" | "cancelled"; step: string; error?: string; ackId?: string; pdfA3Url?: string; xmlUrl?: string }>;
  validateEInvoiceXml(params: { xml: string; format: string }): Promise<{ valid: boolean; errors: Array<{ severity: string; location: string; message: string; rule: string }>; validator: "kosit" | "mustang" | "xsd" | "schematron"; durationMs: number }>;
  exportDatev(params: { periodStart: string; periodEnd: string; format: string }): Promise<{ fileUrl: string; filename: string; rowCount: number; fiscalPeriod: string; encoding: "cp1252" }>;

  // E-Invoicing Day 4 endpoints (PR #414 + FACe PR #411 + TicketBAI PR #356; 404 → stub fallback)
  exportEInvoice(params: {
    invoiceId: string;
    format: import("./client.js").McpEInvoiceExportFormat;
    signed?: boolean;
    senderParticipantId?: string;
    receiverParticipantId?: string;
    buyerReference?: string;
    purchaseOrderReference?: string;
  }): Promise<import("./client.js").EInvoiceExportResult>;
  faceSubmit(params: { invoiceId: string; mode: "mock" | "sandbox" | "production" }): Promise<{ status: "submitted"; numeroRegistro: string; codigo: string; descripcion: string; idempotent?: boolean }>;
  faceStatus(params: { invoiceId: string }): Promise<{ numeroRegistro: string; estadoTramitacion: string | null; codigo: string | null; descripcion: string | null; motivo: string | null }>;
  ticketbaiSubmit(params: { invoiceId: string; sandbox: boolean }): Promise<{ tbaiId: string; territory: "bizkaia" | "gipuzkoa" | "araba"; status: "submitted" | "accepted" | "rejected" | "error"; sandbox: boolean; qrUrl?: string }>;
  ticketbaiStatus(params: { invoiceId: string }): Promise<{ tbaiId: string; territory: "bizkaia" | "gipuzkoa" | "araba"; status: "submitted" | "accepted" | "rejected" | "error"; rejectionReason?: string; error?: string }>;
  // kSeFSubmit omitted — always-stub (public KSeF endpoint not yet exposed)

  // Stay — vacation rental endpoints (/v1/stay/*)
  listReservations(params?: { propertyId?: string; status?: string; checkInFrom?: string; checkInTo?: string; fields?: string; limit?: number; offset?: number; after?: string }): Promise<PaginatedResponse<Record<string, unknown>>>;
  getReservation(id: string): Promise<Record<string, unknown>>;
  createReservation(data: Record<string, unknown>): Promise<Record<string, unknown>>;
  listProperties(params?: { q?: string; isActive?: boolean; fields?: string; limit?: number; offset?: number; after?: string }): Promise<PaginatedResponse<Record<string, unknown>>>;
  syncChannel(channelId: string, direction: "pull" | "push" | "both"): Promise<Record<string, unknown>>;

  // POS — point of sale endpoints (/v1/pos/*)
  listTerminals(params?: { locationId?: string; limit?: number; offset?: number }): Promise<PaginatedResponse<Record<string, unknown>>>;
  getSale(id: string): Promise<Record<string, unknown>>;
  listSales(params?: { terminalId?: string; status?: string; from?: string; to?: string; limit?: number; offset?: number; after?: string }): Promise<PaginatedResponse<Record<string, unknown>>>;
  refundSale(id: string, data?: { amountCents?: number; reason?: string }): Promise<Record<string, unknown>>;

  // Kitchen — kitchen display system endpoints (/v1/kitchen/*)
  listKitchenTickets(params?: { status?: string; stationId?: string; limit?: number; offset?: number; after?: string }): Promise<PaginatedResponse<Record<string, unknown>>>;
  getKitchenTicket(id: string): Promise<Record<string, unknown>>;
  updateKitchenTicket(id: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  listKitchenStations(params?: { limit?: number; offset?: number }): Promise<PaginatedResponse<Record<string, unknown>>>;
  listMenuItems(params?: { q?: string; isActive?: boolean; limit?: number; offset?: number; after?: string }): Promise<PaginatedResponse<Record<string, unknown>>>;

  // Banking endpoints (/v1/banking/*)
  listBankAccounts(params?: { limit?: number; offset?: number }): Promise<PaginatedResponse<Record<string, unknown>>>;
  getBankAccount(id: string): Promise<Record<string, unknown>>;
  listTransactions(params?: { accountId?: string; from?: string; to?: string; status?: string; category?: string; limit?: number; offset?: number; after?: string }): Promise<PaginatedResponse<Record<string, unknown>>>;
  getBankingTransactionSuggestions(transactionId: string, params?: { limit?: number }): Promise<BankTransactionSuggestions>;
  categorizeTransaction(id: string, data: { category: string; notes?: string }): Promise<Record<string, unknown>>;
  matchTransactionToDocument(transactionId: string, data: { documentId: string; documentType: "invoice" | "expense"; notes?: string }): Promise<Record<string, unknown>>;

  // Fiscal endpoints (/v1/fiscal/*)
  getFiscalModeloSummary(modeloCode: string, period?: string): Promise<Record<string, unknown>>;
  getVerifactuStatus(invoiceId: string): Promise<Record<string, unknown>>;
  resubmitVerifactu(invoiceId: string): Promise<Record<string, unknown>>;
  getTicketbaiStatus(invoiceId: string): Promise<Record<string, unknown>>;

  // Time tracking endpoints (/v1/time/*)
  listTimeEntries(params?: { userId?: string; projectId?: string; from?: string; to?: string; billable?: boolean; limit?: number; offset?: number; after?: string }): Promise<PaginatedResponse<Record<string, unknown>>>;
  getTimeEntry(id: string): Promise<Record<string, unknown>>;
  createTimeEntry(data: Record<string, unknown>): Promise<Record<string, unknown>>;
  updateTimeEntry(id: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  deleteTimeEntry(id: string): Promise<void>;
  getTimeSummary(params: { from: string; to: string; userId?: string; projectId?: string; groupBy?: string }): Promise<Record<string, unknown>>;

  // Recurring invoice endpoints (/v1/recurring/*)
  listRecurringInvoices(params?: { status?: string; limit?: number; offset?: number }): Promise<PaginatedResponse<Record<string, unknown>>>;
  getRecurringInvoice(id: string): Promise<Record<string, unknown>>;
  createRecurringInvoice(data: Record<string, unknown>): Promise<Record<string, unknown>>;
  updateRecurringInvoice(id: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  pauseRecurringInvoice(id: string): Promise<Record<string, unknown>>;
  resumeRecurringInvoice(id: string): Promise<Record<string, unknown>>;
  deleteRecurringInvoice(id: string): Promise<void>;
  runRecurringNow(templateId: string, options?: { draftOnly?: boolean }): Promise<Record<string, unknown>>;

  // Team management endpoints (/v1/team/*)
  listTeamMembers(params?: { role?: string; status?: string; limit?: number; offset?: number }): Promise<PaginatedResponse<Record<string, unknown>>>;
  inviteTeamMember(data: { email: string; role: string; name?: string }): Promise<Record<string, unknown>>;
  updateTeamMemberRole(memberId: string, role: string): Promise<Record<string, unknown>>;
  removeTeamMember(memberId: string): Promise<void>;

  // Audit GL endpoints (/v1/gl/*) — Day 1 Megasprint PR #395.
  approveGLEntry(entryId: string, notes?: string): Promise<Record<string, unknown>>;
  rejectGLEntry(entryId: string, note: string): Promise<Record<string, unknown>>;
  getGLEntryAuditLog(entryId: string): Promise<Record<string, unknown>>;

  // White-label portal domain endpoints (/v1/portal/domain/*) — Day 1 Megasprint PR #397.
  addCustomPortalDomain(data: { domain: string; workspaceId?: string }): Promise<Record<string, unknown>>;
  verifyCustomPortalDomain(data: { domain: string }): Promise<Record<string, unknown>>;
  removeCustomPortalDomain(data: { domain: string }): Promise<Record<string, unknown>>;

  // Self-onboard + VIES endpoints (/v1/portal/onboard/*) — Day 1 Megasprint PR #398.
  generatePortalOnboardLink(data: { email: string; name?: string; expiresInHours?: number; workspaceId?: string }): Promise<Record<string, unknown>>;
  lookupTaxIdViaVIES(data: { vatNumber: string; countryCode: string }): Promise<Record<string, unknown>>;

  // IGIC endpoints (/v1/igic/*) — Day 1 Megasprint PR #390.
  getIgicModeloSummary(modeloCode: string, params?: { year?: string; period?: string }): Promise<Record<string, unknown>>;
  calculateAiem(data: { ncCode: string; amount: number; description?: string }): Promise<Record<string, unknown>>;

  // Impuesto Sociedades endpoints (/v1/is/*) — Day 1 Megasprint PR #392.
  getISSummary(modeloCode: string, params?: { year?: string; installment?: string }): Promise<Record<string, unknown>>;

  // Bank rules endpoints (/v1/banking/rules) — Day 1 Megasprint PR #394 (Q3-flagged).
  listBankRules(params?: { isActive?: boolean; limit?: number; offset?: number }): Promise<import("./types.js").PaginatedResponse<Record<string, unknown>>>;
  createBankRule(data: { name: string; bankConditions: Array<{ field: string; operator: string; value: string }>; action: string; actionConfig: Record<string, unknown>; isActive?: boolean }): Promise<Record<string, unknown>>;

  // Gestoria endpoints (/v1/gestoria/*) — Wave Fase 1 surface for accountants.
  // Backend lands with Frihet-ERP PRs #383 (bulk send), #384 (aging), #385
  // (messaging). REST routes will proxy callables + Firestore reads.
  sendGestoriaMessage(data: {
    workspaceId: string;
    parentType: "documentRequest" | "filingItem" | "obligation";
    parentId: string;
    body: string;
  }): Promise<Record<string, unknown>>;
  listGestoriaMessages(params: {
    workspaceId: string;
    parentType: "documentRequest" | "filingItem" | "obligation";
    parentId: string;
    limit?: number;
    before?: string;
  }): Promise<{ messages: Array<Record<string, unknown>>; hasMore: boolean }>;
  createGestoriaTemplate(data: {
    name: string;
    title: string;
    description: string;
    dueDateOffsetDays: number;
    attachmentRequired?: boolean;
    variables?: Array<{ key: string; label?: string; defaultValue?: string }>;
  }): Promise<{ templateId: string }>;
  bulkSendGestoriaTemplate(data: {
    templateId: string;
    clientWorkspaceIds: string[];
    periodOverrides?: { quarter?: string | number; year?: string | number; month?: string | number };
  }): Promise<Record<string, unknown>>;
  getGestoriaAgingConsolidated(params?: { workspaceIds?: string[]; asOf?: string; bustCache?: boolean }): Promise<Record<string, unknown>>;

  // Live HR endpoints (/v1/leaves, /v1/time-entries, /v1/anomalies).
  listLeaves(params?: { employeeId?: string; status?: string; from?: string; to?: string; limit?: number; offset?: number; after?: string }): Promise<PaginatedResponse<Record<string, unknown>>>;
  createLeaveRequest(data: { employeeId: string; type: string; startDate: string; endDate: string; reason?: string }): Promise<Record<string, unknown>>;
  approveLeave(leaveId: string, data?: { reason?: string }): Promise<Record<string, unknown>>;
  rejectLeave(leaveId: string, data: { reason: string }): Promise<Record<string, unknown>>;
  cancelLeave(leaveId: string): Promise<Record<string, unknown>>;
  attendanceClockIn(data: { employeeId: string; mood?: string; location?: string }, idempotencyKey?: string): Promise<Record<string, unknown>>;
  attendanceClockOut(entryId: string, idempotencyKey?: string): Promise<Record<string, unknown>>;
  getOvertimeReport(params: { period: string; employeeId?: string }): Promise<Record<string, unknown>>;
  listAnomalies(params?: { type?: string; severity?: string; from?: string; to?: string; limit?: number; offset?: number }): Promise<PaginatedResponse<Record<string, unknown>>>;

  // Webhook trust-area extensions (/v1/webhooks/:id/test) — D4-B megasprint.
  testWebhook(id: string, data?: { eventType?: string }): Promise<Record<string, unknown>>;

  // Live, read-only payroll preparation endpoints (/v1/payroll/prep/*).
  exportPayroll(params: { format: "a3" | "contasol" | "sage" | "siltra"; month: string }): Promise<Record<string, unknown>>;
  getPayrollChecklist(params: { month: string }): Promise<Record<string, unknown>>;

  // (Onboarding endpoints /v1/onboarding/* withdrawn via #124 — Frihet-ERP has
  //  no /v1/onboarding/* family. Interface methods removed alongside the tool
  //  registrations; if the ERP family ships later, restore the methods and
  //  the corresponding src/tools/onboarding.ts registration.)

  // Permissions reporting endpoints (/v1/permissions/*). These describe the
  // RBAC model and API-key scope state; they are not exhaustive authorization.
  getPermissionsMatrix(): Promise<Record<string, unknown>>;
  getMyPermissions(): Promise<Record<string, unknown>>;

  // Period reads are live; close/reopen remain honest ERP 501 responses.
  getCurrentPeriod(params?: { fiscalYear?: string }): Promise<Record<string, unknown>>;
  closePeriod(data: { type: "monthly" | "quarterly" }): Promise<Record<string, unknown>>;
  reopenPeriod(data: { periodId: string; reason: string }): Promise<Record<string, unknown>>;
}
