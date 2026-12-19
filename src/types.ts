/**
 * Shared types for the Frihet MCP server.
 */

// -- API response envelope --

export interface PaginatedResponse<T> {
  data: T[];
  total: number;
  limit: number;
  offset: number;
  nextCursor?: string;
  /** Present, and `true`, only when the API stopped at its limit of 500 records. Internal to the pages of the search tools: their answers to a host do not carry it (`global_search` has its own type, which declares it). */
  truncated?: boolean;
}

export interface ApiError {
  error: string;
  message?: string;
  detail?: string;
}

// -- Pagination params --

export interface PaginationParams {
  limit?: number;
  offset?: number;
}

// -- Address --

export interface Address {
  street?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  country?: string;
}

// -- Invoice --

export interface InvoiceItem {
  description: string;
  quantity: number;
  unitPrice: number;
}

export interface Invoice {
  id: string;
  clientName: string;
  items: InvoiceItem[];
  issueDate?: string;
  dueDate?: string;
  status?: string;
  notes?: string;
  taxRate?: number;
  operationType?: "service" | "goods";
  fiscalTreatment?: "not_subject_location" | "export_exempt";
  total?: number;
  createdAt?: string;
  updatedAt?: string;
}

export type CreateInvoiceInput = Pick<Invoice, "clientName" | "items"> &
  Partial<Pick<Invoice, "issueDate" | "dueDate" | "status" | "notes" | "taxRate" | "operationType" | "fiscalTreatment">>;

export type UpdateInvoiceInput = Partial<CreateInvoiceInput>;

// -- Expense --

export interface Expense {
  id: string;
  description: string;
  amount: number;
  category?: string;
  date?: string;
  vendor?: string;
  taxDeductible?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export type CreateExpenseInput = Pick<Expense, "description" | "amount"> &
  Partial<Pick<Expense, "category" | "date" | "vendor" | "taxDeductible">>;

export type UpdateExpenseInput = Partial<CreateExpenseInput>;

// -- Client --

export interface Client {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  taxId?: string;
  address?: Address;
  createdAt?: string;
  updatedAt?: string;
}

export type CreateClientInput = Pick<Client, "name"> &
  Partial<Pick<Client, "email" | "phone" | "taxId" | "address">>;

export type UpdateClientInput = Partial<CreateClientInput>;

// -- Product --

export interface Product {
  id: string;
  name: string;
  unitPrice: number;
  description?: string;
  taxRate?: number;
  createdAt?: string;
  updatedAt?: string;
}

export type CreateProductInput = Pick<Product, "name" | "unitPrice"> &
  Partial<Pick<Product, "description" | "taxRate">>;

export type UpdateProductInput = Partial<CreateProductInput>;

// -- Quote --

export interface QuoteItem {
  description: string;
  quantity: number;
  unitPrice: number;
}

export interface Quote {
  id: string;
  clientName: string;
  items: QuoteItem[];
  validUntil?: string;
  notes?: string;
  status?: string;
  total?: number;
  createdAt?: string;
  updatedAt?: string;
}

export type CreateQuoteInput = Pick<Quote, "clientName" | "items"> &
  Partial<Pick<Quote, "validUntil" | "notes" | "status">>;

export type UpdateQuoteInput = Partial<CreateQuoteInput>;

// -- Webhook --

export interface Webhook {
  id: string;
  userId?: string;
  name: string;
  url: string;
  events: string[];
  status: "active" | "inactive" | "paused";
  metadata?: Record<string, unknown>;
  hasSecret: boolean;
  pausedReason?: string;
  lastTriggeredAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface CreateWebhookInput {
  name: string;
  url: string;
  events: string[];
  status?: "active" | "inactive";
  metadata?: Record<string, unknown>;
  secret?: string;
}

export interface UpdateWebhookInput {
  name?: string;
  url?: string;
  events?: string[];
  status?: "active" | "inactive" | "paused";
  metadata?: Record<string, unknown>;
  secret?: string;
}

/** Create may echo only the caller-supplied signing secret, once. */
export type CreateWebhookResult = Webhook & { secret?: string };

/** Read-only rankings returned by GET /banking/transactions/{id}/suggestions. */
export interface ReconciliationSuggestion {
  documentId: string;
  documentType: "invoice" | "expense";
  score: number;
  confidence: number;
  suggested: boolean;
  amountDiff: number;
  dateDiff: number;
  reasons: string[];
  breakdown: Array<{
    signal: "amount" | "date" | "reference" | "counterparty";
    points: number;
    similarity: number;
    reason: string;
  }>;
}

export interface BankTransactionSuggestions {
  transactionId: string;
  limit: number;
  suggestions: ReconciliationSuggestion[];
  _demo?: true;
  _demoNotice?: string;
}
