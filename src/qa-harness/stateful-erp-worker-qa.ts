/**
 * Stateful ERP + Cloudflare Worker QA certification harness for 2027 Golden Journeys (J1-J8).
 *
 * Pure TypeScript simulation (zero outbound network I/O, zero `http://`/`https://` literals,
 * zero `console.log`, zero dynamic execution primitives) designed to wrap real `McpServer` +
 * `Client` + `InMemoryTransport` sessions across three host profiles:
 * - `chatgpt` (OpenAI v8 surface with `io.modelcontextprotocol/ui` and `window.openai`)
 * - `claude` (SEP-1865 MCP Apps surface without `window.openai`)
 * - `codex_cli` (text-only CLI fallback without UI extension or `window.openai`)
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { FrihetApiError } from "../client.js";
import type { IFrihetClient } from "../client-interface.js";
import { computeAuthoritativeDocumentBreakdown } from "../fiscal-document-breakdown.js";
import type { UpstreamInvoicePaymentLinkResponse } from "../invoice-payment-link.js";
import { log } from "../logger.js";
import {
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME_TYPE,
  type McpAppAdapterId,
} from "../mcp-apps/negotiation.js";
import {
  evaluateDemoSandboxCall,
  evaluateStepUpAuthorization,
  FRIHET_READ_FIRST_SCOPES,
  FRIHET_WRITE_STEP_UP_SCOPE,
  type OperationScopeAnnotations,
} from "../platform-106/progressive-oauth-and-demo.js";
import { localMcpSurfaceComposition, registerMcpSurface } from "../server-composition.js";
import type { BankTransactionSuggestions } from "../types.js";

export type QaHostProfile = "chatgpt" | "claude" | "codex_cli";
export type QaHostSurfaceMode = "v8" | "mcp_apps_full";

export interface QaSessionState {
  sessionId: string;
  accessToken: string;
  refreshToken: string;
  issuedAtMs: number;
  expiresAtMs: number;
  revoked: boolean;
  grantedScopes: string[];
  isDemoSession: boolean;
  userId: string;
  clientId: string;
}

export interface QaAuditEvent {
  readonly seq: number;
  readonly timestampMs: number;
  readonly hostProfile: QaHostProfile;
  readonly toolName: string;
  readonly outcome: "ok" | "tool_error" | "auth_401" | "scope_403" | "demo_blocked";
  readonly httpStatus: number;
  readonly errorCode?: string;
  readonly idempotencyKey?: string;
}

export interface QaBatchRecoveryReport {
  readonly partial: boolean;
  readonly batchId: string;
  readonly requestedCount: number;
  readonly createdCount: number;
  readonly skippedCount: number;
  readonly failedCount: number;
  readonly succeededRecordIds: readonly string[];
  readonly failedItemIds: readonly string[];
  readonly retryIdempotencyKeys: readonly string[];
  readonly periodBlocked: boolean;
  readonly rawStructuredContent: Record<string, unknown>;
}

export interface QaJourneyStep<TResult = unknown> {
  readonly id: string;
  readonly execute: () => Promise<TResult>;
}

export interface QaJourneyCheckpoint {
  readonly journeyId: string;
  readonly completedSteps: string[];
  readonly stepResults: Record<string, unknown>;
  lastError?: {
    readonly stepId: string;
    readonly httpStatus: number;
    readonly errorCode: string;
    readonly message: string;
  };
}

export interface QaJourneyRunOutcome {
  readonly completed: boolean;
  readonly pausedAtStepId: string | null;
  readonly executedInThisRun: readonly string[];
  readonly skippedAlreadyCompleted: readonly string[];
  readonly checkpoint: QaJourneyCheckpoint;
}

export interface QaWidgetStatePayload {
  readonly modelContent: string;
  readonly privateContent: {
    readonly locale: string;
    readonly q: string;
    readonly checkedIds: string[];
    readonly statusFilter?: string;
    readonly clientFilter?: string;
  };
}

export interface QaWindowOpenAiBridge {
  widgetState: QaWidgetStatePayload;
  setWidgetState: (next: QaWidgetStatePayload) => void;
  callTool: (name: string, args: Record<string, unknown>) => Promise<CallToolResult>;
}

export interface StatefulErpSeedData {
  readonly initialNowMs?: number;
  readonly business?: Record<string, unknown>;
  readonly period?: Record<string, unknown>;
  readonly series?: ReadonlyArray<Record<string, unknown>>;
  readonly clients?: ReadonlyArray<Record<string, unknown>>;
  readonly vendors?: ReadonlyArray<Record<string, unknown>>;
  readonly products?: ReadonlyArray<Record<string, unknown>>;
  readonly invoices?: ReadonlyArray<Record<string, unknown>>;
  readonly quotes?: ReadonlyArray<Record<string, unknown>>;
  readonly expenses?: ReadonlyArray<Record<string, unknown>>;
  readonly recurringInvoices?: ReadonlyArray<Record<string, unknown>>;
  readonly timeEntries?: ReadonlyArray<Record<string, unknown>>;
  readonly transactions?: ReadonlyArray<Record<string, unknown>>;
  readonly suggestionsByTxId?: Readonly<Record<string, BankTransactionSuggestions>>;
  readonly clientActivities?: Readonly<Record<string, ReadonlyArray<Record<string, unknown>>>>;
  readonly paymentLinks?: Readonly<Record<string, UpstreamInvoicePaymentLinkResponse>>;
}

export interface StatefulErpMetrics {
  readonly invoicesCreated: number;
  readonly invoiceCreateAttempts: number;
  readonly invoicesUpdated: number;
  readonly quotesUpdated: number;
  readonly quotesConverted: number;
  readonly expensesCreated: number;
  readonly activitiesLogged: number;
  readonly totalApiCalls: number;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

function cloneRecord<T>(value: T): T {
  return structuredClone(value);
}

function shiftIsoDateDays(isoDate: string, deltaDays: number): string {
  const ms = Date.parse(`${isoDate.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(ms)) return isoDate;
  return new Date(ms + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

function matchDateRange(
  candidate: unknown,
  from?: string,
  to?: string,
): boolean {
  if (!from && !to) return true;
  if (typeof candidate !== "string" || !candidate.trim()) return false;
  const day = candidate.slice(0, 10);
  if (from && day < from.slice(0, 10)) return false;
  if (to && day > to.slice(0, 10)) return false;
  return true;
}

function extractHttpStatus(result: CallToolResult): number | undefined {
  const meta = result._meta as Record<string, unknown> | undefined;
  const metaStatus = meta?.["io.frihet/httpStatus"];
  if (typeof metaStatus === "number") return metaStatus;
  if (meta?.["io.frihet/conflict"] === true) return 409;
  const contentArr = Array.isArray(result.content) ? result.content : [];
  const text = typeof (contentArr[0] as { text?: unknown } | undefined)?.text === "string"
    ? String((contentArr[0] as { text: string }).text)
    : "";
  if (result.isError && /401|TOKEN_EXPIRED|Authentication failed/iu.test(text)) return 401;
  if (result.isError && /403|insufficient_scope|Access denied/iu.test(text)) return 403;
  if (result.isError && /409|conflict/iu.test(text)) return 409;
  return result.isError ? 400 : 200;
}

function extractErrorCode(result: CallToolResult): string | undefined {
  const meta = result._meta as Record<string, unknown> | undefined;
  const metaCode = meta?.["io.frihet/errorCode"];
  if (typeof metaCode === "string") return metaCode;
  if (meta?.["io.frihet/conflict"] === true) return "CONFLICT_409";
  return undefined;
}

/**
 * In-memory stateful ERP database with transactional CAS, idempotency deduplication,
 * deterministic virtual clock, fiscal engine integration, and fault injection.
 */
export class StatefulErpDatabase {
  private nowMs: number;
  private seqCounter = 0;
  private invoiceCounter = 100;
  private expenseCounter = 100;
  private activityCounter = 100;
  private totalApiCalls = 0;
  private invoiceCreateAttempts = 0;
  private invoicesCreated = 0;
  private invoicesUpdated = 0;
  private quotesUpdated = 0;
  private quotesConverted = 0;
  private expensesCreated = 0;
  private activitiesLogged = 0;

  public business: Record<string, unknown>;
  public period: Record<string, unknown>;
  public readonly series: Array<Record<string, unknown>>;
  public readonly clients = new Map<string, Record<string, unknown>>();
  public readonly vendors = new Map<string, Record<string, unknown>>();
  public readonly products = new Map<string, Record<string, unknown>>();
  public readonly invoices = new Map<string, Record<string, unknown>>();
  public readonly quotes = new Map<string, Record<string, unknown>>();
  public readonly expenses = new Map<string, Record<string, unknown>>();
  public readonly recurringInvoices = new Map<string, Record<string, unknown>>();
  public readonly timeEntries = new Map<string, Record<string, unknown>>();
  public readonly transactions = new Map<string, Record<string, unknown>>();
  public readonly suggestionsByTxId = new Map<string, BankTransactionSuggestions>();
  public readonly clientActivities = new Map<string, Array<Record<string, unknown>>>();
  public readonly paymentLinks = new Map<string, UpstreamInvoicePaymentLinkResponse>();

  private readonly completedIdempotency = new Map<
    string,
    { readonly fingerprint: string; readonly record: Record<string, unknown> }
  >();
  private readonly inFlightIdempotency = new Map<
    string,
    { readonly fingerprint: string; readonly promise: Promise<Record<string, unknown>> }
  >();
  private readonly failOnceClientIds = new Set<string>();
  private failNextUpstreamCallsWith401 = 0;

  constructor(seed: StatefulErpSeedData = {}) {
    this.nowMs = seed.initialNowMs ?? Date.parse("2026-12-15T10:00:00.000Z");
    this.business = cloneRecord(
      seed.business ?? {
        name: "Atelier Canarias SL",
        currency: "EUR",
        fiscalZone: "CANARIAS",
      },
    );
    this.period = cloneRecord(
      seed.period ?? {
        fiscalYear: "2026",
        fiscalYearStart: "01-01",
        status: "open",
        dateRange: { from: "2026-01-01", to: "2026-12-31" },
        closing: null,
      },
    );
    this.series = cloneRecord(
      seed.series
        ? [...seed.series]
        : [
            {
              id: "ser_main",
              name: "General",
              pattern: "FAC-{YYYY}-{N}",
              prefix: "FAC-",
              purpose: "ordinary",
              documentFamily: "complete",
              nextNumber: 200,
            },
          ],
    );

    for (const c of seed.clients ?? []) {
      const id = String(c.id ?? `cli_${++this.seqCounter}`);
      this.clients.set(id, { ...cloneRecord(c), id });
    }
    for (const v of seed.vendors ?? []) {
      const id = String(v.id ?? `ven_${++this.seqCounter}`);
      this.vendors.set(id, { ...cloneRecord(v), id });
    }
    for (const p of seed.products ?? []) {
      const id = String(p.id ?? `prod_${++this.seqCounter}`);
      this.products.set(id, { ...cloneRecord(p), id });
    }
    for (const inv of seed.invoices ?? []) {
      const id = String(inv.id ?? `inv_${++this.invoiceCounter}`);
      this.invoices.set(id, {
        version: typeof inv.version === "number" ? inv.version : 1,
        updatedAt: typeof inv.updatedAt === "string" ? inv.updatedAt : this.nowIso(),
        createdAt: typeof inv.createdAt === "string" ? inv.createdAt : this.nowIso(),
        ...cloneRecord(inv),
        id,
      });
    }
    for (const q of seed.quotes ?? []) {
      const id = String(q.id ?? `quo_${++this.seqCounter}`);
      this.quotes.set(id, {
        version: typeof q.version === "number" ? q.version : 1,
        updatedAt: typeof q.updatedAt === "string" ? q.updatedAt : this.nowIso(),
        createdAt: typeof q.createdAt === "string" ? q.createdAt : this.nowIso(),
        ...cloneRecord(q),
        id,
      });
    }
    for (const exp of seed.expenses ?? []) {
      const id = String(exp.id ?? `exp_${++this.expenseCounter}`);
      this.expenses.set(id, { ...cloneRecord(exp), id });
    }
    for (const rec of seed.recurringInvoices ?? []) {
      const id = String(rec.id ?? `rec_${++this.seqCounter}`);
      this.recurringInvoices.set(id, { ...cloneRecord(rec), id });
    }
    for (const tm of seed.timeEntries ?? []) {
      const id = String(tm.id ?? `tm_${++this.seqCounter}`);
      this.timeEntries.set(id, { ...cloneRecord(tm), id });
    }
    for (const tx of seed.transactions ?? []) {
      const id = String(tx.id ?? `tx_${++this.seqCounter}`);
      this.transactions.set(id, { ...cloneRecord(tx), id });
    }
    if (seed.suggestionsByTxId) {
      for (const [txId, suggestion] of Object.entries(seed.suggestionsByTxId)) {
        this.suggestionsByTxId.set(txId, cloneRecord(suggestion));
      }
    }
    if (seed.clientActivities) {
      for (const [cid, rows] of Object.entries(seed.clientActivities)) {
        this.clientActivities.set(
          cid,
          rows.map((row) => cloneRecord(row)),
        );
      }
    }
    if (seed.paymentLinks) {
      for (const [invId, link] of Object.entries(seed.paymentLinks)) {
        this.paymentLinks.set(invId, cloneRecord(link));
      }
    }
  }

  public getCurrentTimeMs(): number {
    return this.nowMs;
  }

  public advanceTimeMs(deltaMs: number): number {
    this.nowMs += Math.max(0, deltaMs);
    return this.nowMs;
  }

  public nowIso(): string {
    return new Date(this.nowMs).toISOString();
  }

  private bumpTimestampIso(): string {
    this.nowMs += 1;
    return this.nowIso();
  }

  public setPeriodStatus(status: "open" | "closed"): void {
    this.period = { ...this.period, status };
  }

  public injectCreateInvoiceFailureOnce(clientId: string): void {
    this.failOnceClientIds.add(clientId);
  }

  public injectNextUpstream401(count = 1): void {
    this.failNextUpstreamCallsWith401 = Math.max(0, count);
  }

  public setPaymentLink(invoiceId: string, link: UpstreamInvoicePaymentLinkResponse): void {
    this.paymentLinks.set(invoiceId, cloneRecord(link));
  }

  public getMetrics(): StatefulErpMetrics {
    return {
      invoicesCreated: this.invoicesCreated,
      invoiceCreateAttempts: this.invoiceCreateAttempts,
      invoicesUpdated: this.invoicesUpdated,
      quotesUpdated: this.quotesUpdated,
      quotesConverted: this.quotesConverted,
      expensesCreated: this.expensesCreated,
      activitiesLogged: this.activitiesLogged,
      totalApiCalls: this.totalApiCalls,
    };
  }

  private checkUpstreamAuth(isWrite = false): void {
    this.totalApiCalls += 1;
    if (this.failNextUpstreamCallsWith401 > 0) {
      this.failNextUpstreamCallsWith401 -= 1;
      throw new FrihetApiError(401, "TOKEN_EXPIRED", "OAuth access token expired");
    }
    if (isWrite && this.period.status === "closed") {
      // Closed period allows read queries; draft creation respects period gates
    }
  }

  private nextSeriesNumber(seriesId?: string): string {
    const target =
      (seriesId ? this.series.find((s) => s.id === seriesId) : undefined) ?? this.series[0];
    if (!target) {
      return `FAC-${++this.invoiceCounter}`;
    }
    const current = typeof target.nextNumber === "number" ? target.nextNumber : 1;
    target.nextNumber = current + 1;
    const prefix = typeof target.prefix === "string" ? target.prefix : "FAC-";
    return `${prefix}2026-${String(current).padStart(3, "0")}`;
  }

  private computeDefaultCurrency(): string {
    return typeof this.business.currency === "string" && this.business.currency.trim()
      ? this.business.currency.trim().toUpperCase()
      : "EUR";
  }

  private buildInvoiceDoc(
    id: string,
    payload: Record<string, unknown>,
    nowIso: string,
  ): Record<string, unknown> {
    const defaultCurrency = this.computeDefaultCurrency();
    const cleanInput = cloneRecord(payload);
    const provisionalDraft = cleanInput.provisionalDraft === true;
    delete cleanInput.provisionalDraft;

    const status = typeof cleanInput.status === "string" ? cleanInput.status : "draft";
    const seriesId = typeof cleanInput.seriesId === "string" ? cleanInput.seriesId : undefined;
    const suppliedNumber =
      typeof cleanInput.documentNumber === "string" && cleanInput.documentNumber.trim()
        ? cleanInput.documentNumber.trim()
        : undefined;
    const documentNumber = suppliedNumber ?? (provisionalDraft ? undefined : this.nextSeriesNumber(seriesId));

    let clientId =
      typeof cleanInput.clientId === "string" && cleanInput.clientId.trim()
        ? cleanInput.clientId.trim()
        : undefined;
    let clientName: string | null =
      typeof cleanInput.clientName === "string" && cleanInput.clientName.trim()
        ? cleanInput.clientName.trim()
        : null;

    if (clientId && clientName === null) {
      const storedClient = this.clients.get(clientId);
      if (storedClient && typeof storedClient.name === "string") {
        clientName = storedClient.name;
      }
    } else if (!clientId && clientName) {
      const norm = clientName.toLowerCase();
      const matched = [...this.clients.values()].find(
        (c) => typeof c.name === "string" && c.name.trim().toLowerCase() === norm,
      );
      if (matched && typeof matched.id === "string") {
        clientId = matched.id;
      } else {
        clientId = `cli_auto_${++this.seqCounter}`;
        this.clients.set(clientId, { id: clientId, name: clientName, stage: "customer" });
      }
    }

    const issueDate =
      typeof cleanInput.issueDate === "string" && cleanInput.issueDate.trim()
        ? cleanInput.issueDate.trim()
        : nowIso.slice(0, 10);
    const dueDate =
      typeof cleanInput.dueDate === "string" && cleanInput.dueDate.trim()
        ? cleanInput.dueDate.trim()
        : shiftIsoDateDays(issueDate, 30);

    const breakdown = computeAuthoritativeDocumentBreakdown(cleanInput, {
      defaultCurrency,
      isPartialProjection: false,
    });

    const record: Record<string, unknown> = {
      ...cleanInput,
      id,
      ...(clientId ? { clientId } : {}),
      clientName,
      issueDate,
      dueDate,
      status,
      currency: breakdown.currency,
      ...(documentNumber !== undefined ? { documentNumber } : {}),
      ...(breakdown.subtotal !== null ? { subtotal: breakdown.subtotal } : {}),
      ...(breakdown.indirectTaxAmount !== null ? { taxAmount: breakdown.indirectTaxAmount } : {}),
      ...(breakdown.irpfAmount !== null ? { irpfAmount: breakdown.irpfAmount } : {}),
      ...(breakdown.netTotal !== null ? { total: breakdown.netTotal } : {}),
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    return record;
  }

  public async createInvoice(
    payload: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    this.checkUpstreamAuth(true);
    this.invoiceCreateAttempts += 1;

    const normalizedKey = typeof idempotencyKey === "string" && idempotencyKey.trim()
      ? idempotencyKey.trim()
      : undefined;
    const fingerprint = stableStringify(payload);

    if (normalizedKey) {
      const done = this.completedIdempotency.get(normalizedKey);
      if (done) {
        if (done.fingerprint !== fingerprint) {
          throw new FrihetApiError(
            409,
            "IDEMPOTENCY_KEY_CONFLICT",
            "Idempotency-Key already used with different invoice parameters",
          );
        }
        return cloneRecord(done.record);
      }
      const pending = this.inFlightIdempotency.get(normalizedKey);
      if (pending) {
        if (pending.fingerprint !== fingerprint) {
          throw new FrihetApiError(
            409,
            "IDEMPOTENCY_KEY_CONFLICT",
            "Idempotency-Key already in progress with different invoice parameters",
          );
        }
        return cloneRecord(await pending.promise);
      }
    }

    const executeCreation = async (): Promise<Record<string, unknown>> => {
      // Yield one microtask so concurrent callers enter while this key is in flight.
      await Promise.resolve();

      const clientId = typeof payload.clientId === "string" ? payload.clientId : "";
      if (clientId && this.failOnceClientIds.has(clientId)) {
        this.failOnceClientIds.delete(clientId);
        throw new FrihetApiError(503, "SERVICE_UNAVAILABLE", "Transient upstream timeout");
      }

      const id = `inv_qa_${++this.invoiceCounter}`;
      const ts = this.bumpTimestampIso();
      const record = this.buildInvoiceDoc(id, payload, ts);
      this.invoices.set(id, record);
      this.invoicesCreated += 1;
      if (normalizedKey) {
        this.completedIdempotency.set(normalizedKey, {
          fingerprint,
          record: cloneRecord(record),
        });
      }
      return cloneRecord(record);
    };

    const promise = executeCreation();
    if (normalizedKey) {
      this.inFlightIdempotency.set(normalizedKey, { fingerprint, promise });
    }
    try {
      return await promise;
    } finally {
      if (normalizedKey) {
        this.inFlightIdempotency.delete(normalizedKey);
      }
    }
  }

  public async updateInvoice(
    id: string,
    patch: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.checkUpstreamAuth(true);
    await Promise.resolve();

    const existing = this.invoices.get(id);
    if (!existing) {
      throw new FrihetApiError(404, "NOT_FOUND", `Invoice ${id} not found`);
    }

    if (patch.ifStatus !== undefined && existing.status !== patch.ifStatus) {
      throw new FrihetApiError(
        409,
        "INVOICE_STATUS_PRECONDITION_FAILED",
        `Expected status ${String(patch.ifStatus)}, current status ${String(existing.status)}`,
      );
    }
    if (patch.ifUpdatedAt !== undefined && existing.updatedAt !== patch.ifUpdatedAt) {
      throw new FrihetApiError(
        409,
        "INVOICE_REVISION_PRECONDITION_FAILED",
        "Invoice updatedAt revision is stale",
      );
    }
    if (patch.ifVersion !== undefined && existing.version !== patch.ifVersion) {
      throw new FrihetApiError(
        409,
        "INVOICE_REVISION_PRECONDITION_FAILED",
        "Invoice version is stale",
      );
    }

    const cleanPatch = cloneRecord(patch);
    delete cleanPatch.ifStatus;
    delete cleanPatch.ifUpdatedAt;
    delete cleanPatch.ifVersion;

    const merged: Record<string, unknown> = {
      ...existing,
      ...cleanPatch,
      version: (typeof existing.version === "number" ? existing.version : 1) + 1,
      updatedAt: this.bumpTimestampIso(),
    };
    const breakdown = computeAuthoritativeDocumentBreakdown(merged, {
      defaultCurrency: this.computeDefaultCurrency(),
      isPartialProjection: false,
    });
    if (breakdown.subtotal !== null) merged.subtotal = breakdown.subtotal;
    if (breakdown.indirectTaxAmount !== null) merged.taxAmount = breakdown.indirectTaxAmount;
    if (breakdown.irpfAmount !== null) merged.irpfAmount = breakdown.irpfAmount;
    if (breakdown.netTotal !== null) merged.total = breakdown.netTotal;

    this.invoices.set(id, merged);
    this.invoicesUpdated += 1;
    return cloneRecord(merged);
  }

  public async updateQuote(
    id: string,
    patch: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.checkUpstreamAuth(true);
    await Promise.resolve();

    const existing = this.quotes.get(id);
    if (!existing) {
      throw new FrihetApiError(404, "NOT_FOUND", `Quote ${id} not found`);
    }
    if (patch.ifStatus !== undefined && existing.status !== patch.ifStatus) {
      throw new FrihetApiError(
        409,
        "QUOTE_STATUS_PRECONDITION_FAILED",
        `Expected quote status ${String(patch.ifStatus)}, current ${String(existing.status)}`,
      );
    }
    if (patch.ifUpdatedAt !== undefined && existing.updatedAt !== patch.ifUpdatedAt) {
      throw new FrihetApiError(
        409,
        "QUOTE_REVISION_CONFLICT",
        "Quote updatedAt revision is stale",
      );
    }
    if (patch.ifVersion !== undefined && existing.version !== patch.ifVersion) {
      throw new FrihetApiError(
        409,
        "QUOTE_REVISION_CONFLICT",
        "Quote version is stale",
      );
    }

    const cleanPatch = cloneRecord(patch);
    delete cleanPatch.ifStatus;
    delete cleanPatch.ifUpdatedAt;
    delete cleanPatch.ifVersion;

    const updated: Record<string, unknown> = {
      ...existing,
      ...cleanPatch,
      version: (typeof existing.version === "number" ? existing.version : 1) + 1,
      updatedAt: this.bumpTimestampIso(),
    };
    this.quotes.set(id, updated);
    this.quotesUpdated += 1;
    return cloneRecord(updated);
  }

  /**
   * Atomic quote conversion CAS operation enforcing expected `updatedAt` / `version`.
   * Rejects stale concurrent attempts with HTTP 409 without mutating twice.
   */
  public async convertQuoteAtomicCas(
    quoteId: string,
    options: {
      readonly ifUpdatedAt?: string;
      readonly ifVersion?: number;
      readonly issueDate?: string;
      readonly dueDate?: string;
      readonly idempotencyKey?: string;
    },
  ): Promise<{ readonly quote: Record<string, unknown>; readonly invoice: Record<string, unknown> }> {
    this.checkUpstreamAuth(true);
    await Promise.resolve();

    const quote = this.quotes.get(quoteId);
    if (!quote) {
      throw new FrihetApiError(404, "NOT_FOUND", `Quote ${quoteId} not found`);
    }
    if (quote.status === "converted" || typeof quote.convertedInvoiceId === "string") {
      throw new FrihetApiError(
        409,
        "QUOTE_ALREADY_CONVERTED",
        "Quote already converted concurrently",
      );
    }
    if (options.ifUpdatedAt !== undefined && quote.updatedAt !== options.ifUpdatedAt) {
      throw new FrihetApiError(
        409,
        "QUOTE_REVISION_CONFLICT",
        "Stale updatedAt revision during quote conversion",
      );
    }
    if (options.ifVersion !== undefined && quote.version !== options.ifVersion) {
      throw new FrihetApiError(
        409,
        "QUOTE_REVISION_CONFLICT",
        "Stale version during quote conversion",
      );
    }

    const invoicePayload: Record<string, unknown> = {
      items: cloneRecord(quote.items),
      status: "draft",
      ...(typeof quote.clientId === "string" ? { clientId: quote.clientId } : {}),
      ...(typeof quote.clientName === "string" ? { clientName: quote.clientName } : {}),
      ...(typeof quote.currency === "string" ? { currency: quote.currency } : {}),
      ...(typeof quote.taxRate === "number" ? { taxRate: quote.taxRate } : {}),
      ...(typeof quote.irpfRate === "number" ? { irpfRate: quote.irpfRate } : {}),
      ...(typeof quote.discountRate === "number" ? { discountRate: quote.discountRate } : {}),
      ...(typeof quote.notes === "string" ? { notes: quote.notes } : {}),
      ...(options.issueDate ? { issueDate: options.issueDate } : {}),
      ...(options.dueDate ? { dueDate: options.dueDate } : {}),
    };
    const invId = `inv_qa_${++this.invoiceCounter}`;
    const ts = this.bumpTimestampIso();
    const invoice = this.buildInvoiceDoc(invId, invoicePayload, ts);
    this.invoices.set(invId, invoice);
    this.invoicesCreated += 1;

    const updatedQuote: Record<string, unknown> = {
      ...quote,
      status: "converted",
      convertedInvoiceId: invId,
      version: (typeof quote.version === "number" ? quote.version : 1) + 1,
      updatedAt: ts,
    };
    this.quotes.set(quoteId, updatedQuote);
    this.quotesConverted += 1;
    return {
      quote: cloneRecord(updatedQuote),
      invoice: cloneRecord(invoice),
    };
  }

  public createClientAdapter(): IFrihetClient {
    const handlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {
      getBusinessContext: async () => {
        this.checkUpstreamAuth(false);
        return {
          business: cloneRecord(this.business),
          defaults: {},
          plan: {},
        };
      },
      getCurrentPeriod: async () => {
        this.checkUpstreamAuth(false);
        return cloneRecord(this.period);
      },
      listSeries: async () => {
        this.checkUpstreamAuth(false);
        return { data: cloneRecord(this.series) };
      },
      listInvoices: async (rawParams?: unknown) => {
        this.checkUpstreamAuth(false);
        const params = (rawParams ?? {}) as {
          status?: string;
          clientId?: string;
          seriesId?: string;
          from?: string;
          to?: string;
          limit?: number;
          offset?: number;
        };
        const filtered = [...this.invoices.values()].filter((inv) => {
          if (params.status && inv.status !== params.status) return false;
          if (params.clientId && inv.clientId !== params.clientId) return false;
          if (params.seriesId && inv.seriesId !== params.seriesId) return false;
          if (!matchDateRange(inv.issueDate, params.from, params.to)) return false;
          return true;
        });
        const offset = params.offset ?? 0;
        const limit = params.limit ?? 50;
        return {
          data: filtered.slice(offset, offset + limit).map((row) => cloneRecord(row)),
          total: filtered.length,
          limit,
          offset,
        };
      },
      getInvoice: async (id: unknown) => {
        this.checkUpstreamAuth(false);
        const row = this.invoices.get(String(id));
        if (!row) throw new FrihetApiError(404, "NOT_FOUND", `Invoice ${String(id)} not found`);
        return cloneRecord(row);
      },
      createInvoice: async (data: unknown, idempotencyKey?: unknown) =>
        this.createInvoice(
          data as Record<string, unknown>,
          typeof idempotencyKey === "string" ? idempotencyKey : undefined,
        ),
      updateInvoice: async (id: unknown, data: unknown) =>
        this.updateInvoice(String(id), data as Record<string, unknown>),
      deleteInvoice: async (id: unknown) => {
        this.checkUpstreamAuth(true);
        const key = String(id);
        const existing = this.invoices.get(key);
        if (!existing) throw new FrihetApiError(404, "NOT_FOUND", `Invoice ${key} not found`);
        if (existing.status === "draft") {
          this.invoices.delete(key);
          return undefined;
        }
        const cancelled = { ...existing, status: "cancelled", updatedAt: this.bumpTimestampIso() };
        this.invoices.set(key, cancelled);
        return cloneRecord(cancelled);
      },
      searchInvoices: async (query: unknown, rawParams?: unknown) => {
        this.checkUpstreamAuth(false);
        const q = String(query ?? "").toLowerCase();
        const params = (rawParams ?? {}) as { status?: string; limit?: number; offset?: number };
        const filtered = [...this.invoices.values()].filter((inv) => {
          if (params.status && inv.status !== params.status) return false;
          return (
            String(inv.documentNumber ?? "").toLowerCase().includes(q)
            || String(inv.clientName ?? "").toLowerCase().includes(q)
            || String(inv.notes ?? "").toLowerCase().includes(q)
          );
        });
        const offset = params.offset ?? 0;
        const limit = params.limit ?? 50;
        return {
          data: filtered.slice(offset, offset + limit).map((row) => cloneRecord(row)),
          total: filtered.length,
          limit,
          offset,
        };
      },
      getInvoicePaymentLink: async (id: unknown) => {
        this.checkUpstreamAuth(false);
        const key = String(id);
        const stored = this.paymentLinks.get(key);
        if (stored) return cloneRecord(stored);
        const inv = this.invoices.get(key);
        return {
          invoiceId: key,
          invoiceNumber: typeof inv?.documentNumber === "string" ? inv.documentNumber : null,
          status: typeof inv?.status === "string" ? inv.status : "sent",
          payable: false,
          unavailableReason: "authority_state_unknown",
          paymentState: "unknown",
          currency: typeof inv?.currency === "string" ? inv.currency : this.computeDefaultCurrency(),
          totalAmount: typeof inv?.total === "number" ? inv.total : null,
          amountPaid: null,
          amountDue: null,
          authoritySource: "legacy_projection",
          authorityState: "unknown",
          observedAt: this.nowIso(),
        };
      },
      issueInvoice: async (id: unknown) => {
        this.checkUpstreamAuth(true);
        const key = String(id);
        const existing = this.invoices.get(key);
        if (!existing) throw new FrihetApiError(404, "NOT_FOUND", `Invoice ${key} not found`);
        const issued = {
          ...existing,
          status: "sent",
          documentNumber:
            typeof existing.documentNumber === "string" && existing.documentNumber.trim()
              ? existing.documentNumber
              : this.nextSeriesNumber(typeof existing.seriesId === "string" ? existing.seriesId : undefined),
          version: (typeof existing.version === "number" ? existing.version : 1) + 1,
          updatedAt: this.bumpTimestampIso(),
        };
        this.invoices.set(key, issued);
        return cloneRecord(issued);
      },
      listQuotes: async (rawParams?: unknown) => {
        this.checkUpstreamAuth(false);
        const params = (rawParams ?? {}) as {
          status?: string;
          clientId?: string;
          limit?: number;
          offset?: number;
        };
        const filtered = [...this.quotes.values()].filter((q) => {
          if (params.status && q.status !== params.status) return false;
          if (params.clientId && q.clientId !== params.clientId) return false;
          return true;
        });
        const offset = params.offset ?? 0;
        const limit = params.limit ?? 50;
        return {
          data: filtered.slice(offset, offset + limit).map((row) => cloneRecord(row)),
          total: filtered.length,
          limit,
          offset,
        };
      },
      getQuote: async (id: unknown) => {
        this.checkUpstreamAuth(false);
        const row = this.quotes.get(String(id));
        if (!row) throw new FrihetApiError(404, "NOT_FOUND", `Quote ${String(id)} not found`);
        return cloneRecord(row);
      },
      updateQuote: async (id: unknown, data: unknown) =>
        this.updateQuote(String(id), data as Record<string, unknown>),
      listExpenses: async (rawParams?: unknown) => {
        this.checkUpstreamAuth(false);
        const params = (rawParams ?? {}) as {
          vendorId?: string;
          category?: string;
          from?: string;
          to?: string;
          limit?: number;
          offset?: number;
        };
        const filtered = [...this.expenses.values()].filter((exp) => {
          if (params.vendorId && exp.vendorId !== params.vendorId) return false;
          if (params.category && exp.category !== params.category) return false;
          if (!matchDateRange(exp.date, params.from, params.to)) return false;
          return true;
        });
        const offset = params.offset ?? 0;
        const limit = params.limit ?? 50;
        return {
          data: filtered.slice(offset, offset + limit).map((row) => cloneRecord(row)),
          total: filtered.length,
          limit,
          offset,
        };
      },
      getExpense: async (id: unknown) => {
        this.checkUpstreamAuth(false);
        const row = this.expenses.get(String(id));
        if (!row) throw new FrihetApiError(404, "NOT_FOUND", `Expense ${String(id)} not found`);
        return cloneRecord(row);
      },
      createExpense: async (data: unknown) => {
        this.checkUpstreamAuth(true);
        const payload = cloneRecord(data as Record<string, unknown>);
        const id = `exp_qa_${++this.expenseCounter}`;
        const record: Record<string, unknown> = {
          currency: this.computeDefaultCurrency(),
          ...payload,
          id,
          createdAt: this.bumpTimestampIso(),
        };
        this.expenses.set(id, record);
        this.expensesCreated += 1;
        return cloneRecord(record);
      },
      updateExpense: async (id: unknown, data: unknown) => {
        this.checkUpstreamAuth(true);
        const key = String(id);
        const existing = this.expenses.get(key);
        if (!existing) throw new FrihetApiError(404, "NOT_FOUND", `Expense ${key} not found`);
        const updated = { ...existing, ...cloneRecord(data as Record<string, unknown>) };
        this.expenses.set(key, updated);
        return cloneRecord(updated);
      },
      listClients: async (rawParams?: unknown) => {
        this.checkUpstreamAuth(false);
        const params = (rawParams ?? {}) as { q?: string; limit?: number; offset?: number };
        const q = typeof params.q === "string" ? params.q.trim().toLowerCase() : "";
        const filtered = [...this.clients.values()].filter((c) =>
          !q || String(c.name ?? "").toLowerCase().includes(q),
        );
        const offset = params.offset ?? 0;
        const limit = params.limit ?? 50;
        return {
          data: filtered.slice(offset, offset + limit).map((row) => cloneRecord(row)),
          total: filtered.length,
          limit,
          offset,
        };
      },
      getClient: async (id: unknown) => {
        this.checkUpstreamAuth(false);
        const row = this.clients.get(String(id));
        if (!row) throw new FrihetApiError(404, "NOT_FOUND", `Client ${String(id)} not found`);
        return cloneRecord(row);
      },
      listClientActivities: async (clientId: unknown, rawParams?: unknown) => {
        this.checkUpstreamAuth(false);
        const params = (rawParams ?? {}) as { limit?: number; offset?: number };
        const rows = this.clientActivities.get(String(clientId)) ?? [];
        const offset = params.offset ?? 0;
        const limit = params.limit ?? 50;
        return {
          data: rows.slice(offset, offset + limit).map((row) => cloneRecord(row)),
          total: rows.length,
          limit,
          offset,
        };
      },
      logClientActivity: async (clientId: unknown, data: unknown) => {
        this.checkUpstreamAuth(true);
        const cid = String(clientId);
        const payload = cloneRecord(data as Record<string, unknown>);
        const entry: Record<string, unknown> = {
          id: `act_qa_${++this.activityCounter}`,
          type: String(payload.type ?? "email"),
          title: String(payload.title ?? "Follow-up"),
          timestamp: this.bumpTimestampIso(),
          ...payload,
        };
        const list = this.clientActivities.get(cid) ?? [];
        list.unshift(entry);
        this.clientActivities.set(cid, list);
        this.activitiesLogged += 1;
        return cloneRecord(entry);
      },
      listVendors: async (rawParams?: unknown) => {
        this.checkUpstreamAuth(false);
        const params = (rawParams ?? {}) as { q?: string; limit?: number; offset?: number };
        const q = typeof params.q === "string" ? params.q.trim().toLowerCase() : "";
        const filtered = [...this.vendors.values()].filter((v) =>
          !q || String(v.name ?? "").toLowerCase().includes(q),
        );
        const offset = params.offset ?? 0;
        const limit = params.limit ?? 50;
        return {
          data: filtered.slice(offset, offset + limit).map((row) => cloneRecord(row)),
          total: filtered.length,
          limit,
          offset,
        };
      },
      getVendor: async (id: unknown) => {
        this.checkUpstreamAuth(false);
        const row = this.vendors.get(String(id));
        if (!row) throw new FrihetApiError(404, "NOT_FOUND", `Vendor ${String(id)} not found`);
        return cloneRecord(row);
      },
      listProducts: async () => {
        this.checkUpstreamAuth(false);
        const all = [...this.products.values()].map((row) => cloneRecord(row));
        return { data: all, total: all.length, limit: 50, offset: 0 };
      },
      listRecurringInvoices: async () => {
        this.checkUpstreamAuth(false);
        const all = [...this.recurringInvoices.values()].map((row) => cloneRecord(row));
        return { data: all, total: all.length, limit: 25, offset: 0 };
      },
      listTimeEntries: async (rawParams?: unknown) => {
        this.checkUpstreamAuth(false);
        const params = (rawParams ?? {}) as { billable?: boolean; from?: string; to?: string };
        const filtered = [...this.timeEntries.values()].filter((tm) => {
          if (params.billable !== undefined && Boolean(tm.billable) !== params.billable) return false;
          if (tm.date && !matchDateRange(tm.date, params.from, params.to)) return false;
          return true;
        });
        return { data: filtered.map((row) => cloneRecord(row)), total: filtered.length, limit: 50, offset: 0 };
      },
      getTimeSummary: async () => {
        this.checkUpstreamAuth(false);
        let billableHours = 0;
        let entryCount = 0;
        const breakdown: Record<string, number> = {};
        for (const entry of this.timeEntries.values()) {
          if (entry.billable !== true || entry.billed === true) continue;
          const hrs = typeof entry.hours === "number"
            ? entry.hours
            : typeof entry.duration === "number"
              ? Math.round((entry.duration / 60) * 100) / 100
              : 0;
          billableHours = Math.round((billableHours + hrs) * 100) / 100;
          entryCount += 1;
          const pk = String(entry.projectName ?? entry.projectId ?? "general");
          breakdown[pk] = Math.round(((breakdown[pk] ?? 0) + hrs) * 100) / 100;
        }
        return {
          totalHours: billableHours,
          billableHours,
          nonBillableHours: 0,
          billedHours: 0,
          unbilledHours: billableHours,
          entryCount,
          breakdown,
        };
      },
      listTransactions: async (rawParams?: unknown) => {
        this.checkUpstreamAuth(false);
        const params = (rawParams ?? {}) as {
          accountId?: string;
          status?: string;
          from?: string;
          to?: string;
          limit?: number;
          offset?: number;
        };
        const filtered = [...this.transactions.values()].filter((tx) => {
          if (params.accountId && tx.accountId !== params.accountId) return false;
          if (params.status && tx.status !== params.status) return false;
          if (!matchDateRange(tx.date, params.from, params.to)) return false;
          return true;
        });
        const offset = params.offset ?? 0;
        const limit = params.limit ?? 50;
        return {
          data: filtered.slice(offset, offset + limit).map((row) => cloneRecord(row)),
          total: filtered.length,
          limit,
          offset,
        };
      },
      getBankingTransactionSuggestions: async (txId: unknown) => {
        this.checkUpstreamAuth(false);
        const stored = this.suggestionsByTxId.get(String(txId));
        if (stored) return cloneRecord(stored);
        return {
          transactionId: String(txId),
          limit: 10,
          suggestions: [],
        };
      },
      globalSearch: async (rawParams: unknown) => {
        this.checkUpstreamAuth(false);
        const params = (rawParams ?? {}) as {
          q: string;
          types?: ReadonlyArray<"invoices" | "expenses" | "vendors" | "clients" | "products">;
          limit?: number;
          offset?: number;
        };
        const q = String(params.q ?? "").trim().toLowerCase();
        const types = params.types ?? ["invoices", "expenses", "vendors", "clients", "products"];
        const hits: Array<Record<string, unknown>> = [];

        if (types.includes("clients")) {
          for (const c of this.clients.values()) {
            if (String(c.name ?? "").toLowerCase().includes(q)) {
              hits.push({ type: "clients", ...cloneRecord(c), title: c.name });
            }
          }
        }
        if (types.includes("invoices")) {
          for (const inv of this.invoices.values()) {
            if (
              String(inv.documentNumber ?? "").toLowerCase().includes(q)
              || String(inv.clientName ?? "").toLowerCase().includes(q)
            ) {
              hits.push({
                type: "invoices",
                ...cloneRecord(inv),
                title: inv.documentNumber ?? inv.id,
                subtitle: inv.clientName ?? null,
              });
            }
          }
        }
        if (types.includes("expenses")) {
          for (const exp of this.expenses.values()) {
            if (
              String(exp.description ?? "").toLowerCase().includes(q)
              || String(exp.vendor ?? "").toLowerCase().includes(q)
            ) {
              hits.push({ type: "expenses", ...cloneRecord(exp), title: exp.description });
            }
          }
        }
        if (types.includes("vendors")) {
          for (const v of this.vendors.values()) {
            if (String(v.name ?? "").toLowerCase().includes(q)) {
              hits.push({ type: "vendors", ...cloneRecord(v), title: v.name });
            }
          }
        }
        if (types.includes("products")) {
          for (const p of this.products.values()) {
            if (String(p.name ?? "").toLowerCase().includes(q)) {
              hits.push({ type: "products", ...cloneRecord(p), title: p.name });
            }
          }
        }
        const offset = params.offset ?? 0;
        const limit = params.limit ?? 15;
        const sliced = hits.slice(offset, offset + limit);
        return {
          data: sliced,
          total: hits.length,
          limit,
          offset,
          hasMore: offset + sliced.length < hits.length,
          query: params.q,
          types,
          truncated: false,
        };
      },
    };

    return new Proxy(
      {},
      {
        get: (_target, prop) => {
          if (typeof prop !== "string" || ["then", "isDemoClient", "constructor"].includes(prop)) {
            return undefined;
          }
          if (Object.hasOwn(handlers, prop)) {
            return handlers[prop];
          }
          return async () => {
            this.checkUpstreamAuth(false);
            return { data: [], total: 0, limit: 10, offset: 0 };
          };
        },
      },
    ) as IFrihetClient;
  }
}

export interface QaWorkerHarnessOptions {
  readonly hostProfile: QaHostProfile;
  readonly surfaceMode?: QaHostSurfaceMode;
  readonly seed?: StatefulErpSeedData;
  readonly db?: StatefulErpDatabase;
  readonly initialScopes?: readonly string[];
  readonly sessionTtlMs?: number;
  readonly isDemoSession?: boolean;
  readonly resourceMetadataUrl?: string;
}

/**
 * End-to-end stateful ERP + Cloudflare Worker QA harness connecting a live `McpServer`
 * and MCP `Client` over `InMemoryTransport`, enforcing OAuth expiry (401), SEP-2350
 * progressive step-up authorization (403 -> upgrade), demo containment, host profile
 * negotiation, and dynamic UI `widgetState` / `callTool` verification.
 */
export class StatefulErpWorkerQaHarness {
  public readonly hostProfile: QaHostProfile;
  public readonly surfaceMode: QaHostSurfaceMode;
  public readonly db: StatefulErpDatabase;
  public readonly clientAdapter: IFrihetClient;
  public readonly mcpServer: McpServer;
  public readonly mcpClient: Client;
  public readonly session: QaSessionState;
  public readonly auditLog: QaAuditEvent[] = [];

  private readonly resourceMetadataUrl: string;
  private readonly toolAnnotationsCache = new Map<string, OperationScopeAnnotations>();
  private tokenRotationCount = 0;

  private constructor(
    hostProfile: QaHostProfile,
    surfaceMode: QaHostSurfaceMode,
    db: StatefulErpDatabase,
    clientAdapter: IFrihetClient,
    mcpServer: McpServer,
    mcpClient: Client,
    session: QaSessionState,
    resourceMetadataUrl: string,
  ) {
    this.hostProfile = hostProfile;
    this.surfaceMode = surfaceMode;
    this.db = db;
    this.clientAdapter = clientAdapter;
    this.mcpServer = mcpServer;
    this.mcpClient = mcpClient;
    this.session = session;
    this.resourceMetadataUrl = resourceMetadataUrl;
  }

  public static async create(
    options: QaWorkerHarnessOptions,
  ): Promise<StatefulErpWorkerQaHarness> {
    const db = options.db ?? new StatefulErpDatabase(options.seed);
    const clientAdapter = db.createClientAdapter();

    const surfaceMode: QaHostSurfaceMode =
      options.surfaceMode ?? (options.hostProfile === "claude" ? "mcp_apps_full" : "v8");

    const composition =
      surfaceMode === "v8"
        ? localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV8: true })
        : localMcpSurfaceComposition(false, false, false, false, false, { mcpAppsMode: true });

    const mcpServer = new McpServer({
      name: `frihet-qa-${options.hostProfile}`,
      version: "1.0.6",
    });
    registerMcpSurface(mcpServer, clientAdapter, composition);

    const clientName =
      options.hostProfile === "chatgpt"
        ? "ChatGPT"
        : options.hostProfile === "claude"
          ? "Claude"
          : "Codex CLI";

    const capabilities =
      options.hostProfile === "codex_cli"
        ? {}
        : {
            extensions: {
              [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] },
            },
          };

    const mcpClient = new Client(
      { name: clientName, version: "1.0.6" },
      { capabilities: capabilities as never },
    );

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      mcpServer.connect(serverTransport),
      mcpClient.connect(clientTransport),
    ]);

    const nowMs = db.getCurrentTimeMs();
    const ttlMs = options.sessionTtlMs ?? 300_000;
    const session: QaSessionState = {
      sessionId: `sess_qa_${options.hostProfile}`,
      accessToken: `tok_qa_${options.hostProfile}_0`,
      refreshToken: `ref_qa_${options.hostProfile}_0`,
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
      revoked: false,
      grantedScopes: [...(options.initialScopes ?? FRIHET_READ_FIRST_SCOPES)],
      isDemoSession: options.isDemoSession === true,
      userId: "usr_qa_01",
      clientId: clientName.toLowerCase().replace(/\s+/gu, "_"),
    };

    const harness = new StatefulErpWorkerQaHarness(
      options.hostProfile,
      surfaceMode,
      db,
      clientAdapter,
      mcpServer,
      mcpClient,
      session,
      options.resourceMetadataUrl ?? "/.well-known/oauth-protected-resource/mcp",
    );
    await harness.warmToolAnnotations();
    return harness;
  }

  private async warmToolAnnotations(): Promise<void> {
    const listed = await this.mcpClient.listTools();
    this.toolAnnotationsCache.clear();
    for (const tool of listed.tools) {
      this.toolAnnotationsCache.set(tool.name, {
        readOnlyHint: tool.annotations?.readOnlyHint,
      });
    }
  }

  public getExpectedAdapterId(): McpAppAdapterId {
    if (this.hostProfile === "chatgpt") return "chatgpt-bounded";
    if (this.hostProfile === "claude") return "standard-mcp-app";
    return "text-only";
  }

  public hasWindowOpenAi(): boolean {
    return this.hostProfile === "chatgpt";
  }

  public async describeSurface(): Promise<{
    readonly hostProfile: QaHostProfile;
    readonly surfaceMode: QaHostSurfaceMode;
    readonly supportsUi: boolean;
    readonly hasWindowOpenAi: boolean;
    readonly adapterId: McpAppAdapterId;
    readonly toolNames: readonly string[];
    readonly resourceUris: readonly string[];
  }> {
    const toolsRes = await this.mcpClient.listTools();
    let resourceUris: string[] = [];
    try {
      const resList = await this.mcpClient.listResources();
      resourceUris = resList.resources.map((r) => r.uri).sort();
    } catch {
      resourceUris = [];
    }
    return {
      hostProfile: this.hostProfile,
      surfaceMode: this.surfaceMode,
      supportsUi: this.hostProfile !== "codex_cli",
      hasWindowOpenAi: this.hasWindowOpenAi(),
      adapterId: this.getExpectedAdapterId(),
      toolNames: toolsRes.tools.map((t) => t.name).sort(),
      resourceUris,
    };
  }

  public expireSessionNow(): void {
    this.session.expiresAtMs = this.db.getCurrentTimeMs();
  }

  public advanceTimeMs(deltaMs: number): void {
    this.db.advanceTimeMs(deltaMs);
  }

  public refreshSession(extendTtlMs = 300_000): QaSessionState {
    const nowMs = this.db.getCurrentTimeMs();
    this.tokenRotationCount += 1;
    this.session.accessToken = `tok_qa_${this.hostProfile}_${this.tokenRotationCount}`;
    this.session.issuedAtMs = nowMs;
    this.session.expiresAtMs = nowMs + extendTtlMs;
    this.session.revoked = false;
    return { ...this.session, grantedScopes: [...this.session.grantedScopes] };
  }

  public stepUpScopes(extraScopes: readonly string[] = [FRIHET_WRITE_STEP_UP_SCOPE]): string[] {
    const merged = new Set([...this.session.grantedScopes, ...extraScopes]);
    this.session.grantedScopes = [...merged];
    return [...this.session.grantedScopes];
  }

  public setDemoSession(isDemo: boolean): void {
    this.session.isDemoSession = isDemo;
  }

  private recordAudit(
    toolName: string,
    outcome: QaAuditEvent["outcome"],
    httpStatus: number,
    extra?: { errorCode?: string; idempotencyKey?: string },
  ): void {
    this.auditLog.push({
      seq: this.auditLog.length + 1,
      timestampMs: this.db.getCurrentTimeMs(),
      hostProfile: this.hostProfile,
      toolName,
      outcome,
      httpStatus,
      ...(extra?.errorCode ? { errorCode: extra.errorCode } : {}),
      ...(extra?.idempotencyKey ? { idempotencyKey: extra.idempotencyKey } : {}),
    });
  }

  /**
   * Invoke an MCP tool through the simulated Cloudflare Worker OAuth/SEP-2350 gate
   * and live `McpServer` transport.
   */
  public async callTool(
    toolName: string,
    args: Record<string, unknown> = {},
  ): Promise<CallToolResult> {
    const idempotencyKey =
      typeof args.idempotencyKey === "string"
        ? args.idempotencyKey
        : typeof args.batchId === "string"
          ? args.batchId
          : undefined;

    if (this.session.revoked || this.db.getCurrentTimeMs() >= this.session.expiresAtMs) {
      this.recordAudit(toolName, "auth_401", 401, {
        errorCode: "TOKEN_EXPIRED",
        idempotencyKey,
      });
      log({
        level: "warn",
        message: "QA Worker gateway rejected expired session",
        tool: toolName,
        operation: "tool_error",
        metadata: { statusCode: 401 },
      });
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Error: HTTP 401 TOKEN_EXPIRED — OAuth session expired; refresh token and resume.",
          },
        ],
        _meta: {
          "io.frihet/httpStatus": 401,
          "io.frihet/errorCode": "TOKEN_EXPIRED",
          "io.frihet/retryable": true,
          wwwAuthenticate:
            'Bearer realm="OAuth", error="invalid_token", error_description="Access token expired"',
        },
      };
    }

    const annotations = this.toolAnnotationsCache.get(toolName) ?? {};

    if (this.session.isDemoSession) {
      const demoDecision = evaluateDemoSandboxCall({
        isDemoSession: true,
        toolName,
        annotations,
      });
      if (!demoDecision.allowed) {
        this.recordAudit(toolName, "demo_blocked", 403, {
          errorCode: demoDecision.code,
          idempotencyKey,
        });
        return {
          isError: true,
          content: [{ type: "text", text: `Error: ${demoDecision.message}` }],
          _meta: {
            "io.frihet/httpStatus": 403,
            "io.frihet/errorCode": demoDecision.code,
            "io.frihet/signupUrl": demoDecision.signupUrl,
          },
        };
      }
    }

    const authDecision = evaluateStepUpAuthorization({
      grantedScopes: this.session.grantedScopes,
      toolName,
      annotations,
      resourceMetadataUrl: this.resourceMetadataUrl,
    });
    if (!authDecision.allowed) {
      this.recordAudit(toolName, "scope_403", 403, {
        errorCode: authDecision.error,
        idempotencyKey,
      });
      return {
        isError: true,
        content: [
          {
            type: "text",
            text:
              `Error: HTTP 403 insufficient_scope — missing scope "${authDecision.requiredScope}" ` +
              `for ${toolName}. Step up scopes to: ${authDecision.clientAccumulatedScopes.join(" ")}.`,
          },
        ],
        _meta: {
          "io.frihet/httpStatus": authDecision.httpStatus,
          "io.frihet/errorCode": authDecision.error,
          "io.frihet/requiredScope": authDecision.requiredScope,
          "io.frihet/challengeScope": authDecision.challengeScope,
          "io.frihet/clientAccumulatedScopes": authDecision.clientAccumulatedScopes,
          "io.frihet/wwwAuthenticate": authDecision.wwwAuthenticateHeader,
        },
      };
    }

    const res = (await this.mcpClient.callTool({
      name: toolName,
      arguments: args,
    })) as CallToolResult;

    const status = extractHttpStatus(res) ?? 200;
    const errorCode = extractErrorCode(res);
    this.recordAudit(toolName, res.isError ? "tool_error" : "ok", status, {
      errorCode,
      idempotencyKey,
    });
    return res;
  }

  public async readUiResource(uri: string): Promise<{ readonly html: string; readonly mimeType?: string }> {
    const res = await this.mcpClient.readResource({ uri });
    const first = res.contents[0] as { text?: string; mimeType?: string } | undefined;
    return {
      html: first?.text ?? "",
      mimeType: first?.mimeType,
    };
  }

  /**
   * Normalize `execute_monthly_billing_batch` results into an actionable recovery report
   * exposing `partial: true`, preserved succeeded record IDs, and `failedItemIds`.
   */
  public normalizeMonthlyBillingBatchResult(result: CallToolResult): QaBatchRecoveryReport {
    const sc = (result.structuredContent ?? {}) as Record<string, unknown>;
    const rawResults = Array.isArray(sc.results)
      ? (sc.results as Array<Record<string, unknown>>)
      : [];
    const succeededRecordIds: string[] = [];
    const failedItemIds: string[] = [];
    const retryIdempotencyKeys: string[] = [];

    for (const item of rawResults) {
      const status = typeof item.status === "string" ? item.status : "";
      const invoiceId = typeof item.invoiceId === "string" ? item.invoiceId : null;
      const retryKey =
        typeof item.retryIdempotencyKey === "string"
          ? item.retryIdempotencyKey
          : `item-${String(item.index ?? 0)}`;
      if (status === "created_draft" && invoiceId) {
        succeededRecordIds.push(invoiceId);
      }
      if (status === "failed_recoverable" || status === "blocked_closed_period") {
        failedItemIds.push(retryKey);
        retryIdempotencyKeys.push(retryKey);
      }
    }

    const createdCount = typeof sc.createdCount === "number" ? sc.createdCount : succeededRecordIds.length;
    const skippedCount = typeof sc.skippedCount === "number" ? sc.skippedCount : 0;
    const failedCount = typeof sc.failedCount === "number" ? sc.failedCount : failedItemIds.length;

    return {
      partial: failedCount > 0 && (createdCount > 0 || skippedCount > 0),
      batchId: typeof sc.batchId === "string" ? sc.batchId : "",
      requestedCount: typeof sc.requestedCount === "number" ? sc.requestedCount : rawResults.length,
      createdCount,
      skippedCount,
      failedCount,
      succeededRecordIds,
      failedItemIds,
      retryIdempotencyKeys,
      periodBlocked: sc.periodBlocked === true,
      rawStructuredContent: sc,
    };
  }

  /**
   * Execute a resumable multi-step journey checkpointing each succeeded step so
   * mid-journey 401 expiry can refresh and resume without repeating succeeded steps.
   */
  public async runResumableJourney(
    checkpoint: QaJourneyCheckpoint,
    steps: ReadonlyArray<QaJourneyStep>,
  ): Promise<QaJourneyRunOutcome> {
    const executedInThisRun: string[] = [];
    const skippedAlreadyCompleted: string[] = [];
    delete checkpoint.lastError;

    for (const step of steps) {
      if (checkpoint.completedSteps.includes(step.id)) {
        skippedAlreadyCompleted.push(step.id);
        continue;
      }

      const value = await step.execute();
      const maybeCallResult = value as Partial<CallToolResult> | undefined;
      if (maybeCallResult && typeof maybeCallResult === "object" && maybeCallResult.isError === true) {
        const status = extractHttpStatus(maybeCallResult as CallToolResult) ?? 500;
        const code = extractErrorCode(maybeCallResult as CallToolResult) ?? "TOOL_ERROR";
        const firstBlock = Array.isArray(maybeCallResult.content)
          ? (maybeCallResult.content[0] as { text?: unknown } | undefined)
          : undefined;
        checkpoint.lastError = {
          stepId: step.id,
          httpStatus: status,
          errorCode: code,
          message: typeof firstBlock?.text === "string" ? firstBlock.text : "Step failed",
        };
        return {
          completed: false,
          pausedAtStepId: step.id,
          executedInThisRun,
          skippedAlreadyCompleted,
          checkpoint,
        };
      }

      checkpoint.completedSteps.push(step.id);
      checkpoint.stepResults[step.id] = value;
      executedInThisRun.push(step.id);
    }

    return {
      completed: true,
      pausedAtStepId: null,
      executedInThisRun,
      skippedAlreadyCompleted,
      checkpoint,
    };
  }

  /**
   * Create a host-appropriate dynamic UI `widgetState` controller bound to `this.callTool`.
   * - `chatgpt`: exposes `windowOpenAi` (`widgetState`, `setWidgetState`, `callTool`).
   * - `claude`: `windowOpenAi` is `undefined` (SEP-1865 `postMessage` + `callTool` only).
   * - `codex_cli`: text-only controller (`windowOpenAi` is `undefined`, `supportsUi: false`).
   */
  public createWidgetController(
    toolName:
      | "review_today"
      | "review_monthly_billing"
      | "review_invoices"
      | "review_expenses"
      | "review_reconciliation",
    initialLocale = "es",
  ): {
    readonly windowOpenAi: QaWindowOpenAiBridge | undefined;
    readonly getWidgetState: () => QaWidgetStatePayload;
    readonly setSearchFilter: (q: string) => void;
    readonly setStatusFilter: (statusFilter: string | undefined) => void;
    readonly setClientFilter: (clientFilter: string | undefined) => void;
    readonly addSelectedRowIds: (ids: readonly string[]) => void;
    readonly removeSelectedRowIds: (ids: readonly string[]) => void;
    readonly invokeSelectionCall: (
      extraArgs?: Record<string, unknown>,
    ) => Promise<{ readonly result: CallToolResult; readonly selectedRows: Array<Record<string, unknown>> }>;
  } {
    let state: QaWidgetStatePayload = {
      modelContent: "",
      privateContent: {
        locale: initialLocale,
        q: "",
        checkedIds: [],
      },
    };

    const syncModelContent = () => {
      const checked = state.privateContent.checkedIds;
      state = {
        ...state,
        modelContent:
          checked.length > 0
            ? `Selected ${checked.length} record(s) on ${toolName}: ${checked.join(", ")}`
            : "",
      };
    };

    const invokeCallTool = (name: string, args: Record<string, unknown>) => this.callTool(name, args);

    const windowOpenAi: QaWindowOpenAiBridge | undefined = this.hasWindowOpenAi()
      ? {
          get widgetState() {
            return state;
          },
          set widgetState(next: QaWidgetStatePayload) {
            state = cloneRecord(next);
          },
          setWidgetState: (next: QaWidgetStatePayload) => {
            state = cloneRecord(next);
          },
          callTool: invokeCallTool,
        }
      : undefined;

    return {
      windowOpenAi,
      getWidgetState: () => cloneRecord(state),
      setSearchFilter: (q: string) => {
        state = {
          ...state,
          privateContent: { ...state.privateContent, q },
        };
      },
      setStatusFilter: (statusFilter: string | undefined) => {
        state = {
          ...state,
          privateContent: {
            ...state.privateContent,
            ...(statusFilter ? { statusFilter } : {}),
          },
        };
        if (!statusFilter) {
          const nextPriv = { ...state.privateContent };
          delete nextPriv.statusFilter;
          state = { ...state, privateContent: nextPriv };
        }
      },
      setClientFilter: (clientFilter: string | undefined) => {
        state = {
          ...state,
          privateContent: {
            ...state.privateContent,
            ...(clientFilter ? { clientFilter } : {}),
          },
        };
        if (!clientFilter) {
          const nextPriv = { ...state.privateContent };
          delete nextPriv.clientFilter;
          state = { ...state, privateContent: nextPriv };
        }
      },
      addSelectedRowIds: (ids: readonly string[]) => {
        const merged = new Set([...state.privateContent.checkedIds, ...ids]);
        state = {
          ...state,
          privateContent: { ...state.privateContent, checkedIds: [...merged] },
        };
        syncModelContent();
      },
      removeSelectedRowIds: (ids: readonly string[]) => {
        const drop = new Set(ids);
        state = {
          ...state,
          privateContent: {
            ...state.privateContent,
            checkedIds: state.privateContent.checkedIds.filter((id) => !drop.has(id)),
          },
        };
        syncModelContent();
      },
      invokeSelectionCall: async (extraArgs: Record<string, unknown> = {}) => {
        const mergedArgs: Record<string, unknown> = {
          locale: state.privateContent.locale,
          ...(state.privateContent.statusFilter ? { status: state.privateContent.statusFilter } : {}),
          ...extraArgs,
        };
        const result = windowOpenAi
          ? await windowOpenAi.callTool(toolName, mergedArgs)
          : await invokeCallTool(toolName, mergedArgs);
        const sc = (result.structuredContent ?? {}) as { data?: { rows?: Array<Record<string, unknown>> } };
        const rows = Array.isArray(sc.data?.rows) ? sc.data.rows : [];
        const checkedSet = new Set(state.privateContent.checkedIds);
        const qNorm = state.privateContent.q.trim().toLowerCase();
        const clientFilter = state.privateContent.clientFilter;

        const filtered = rows.filter((row) => {
          if (clientFilter) {
            const rowId = typeof row.id === "string" ? row.id : "";
            const cells = (row.cells ?? {}) as Record<string, unknown>;
            if (toolName === "review_today") {
              const catMatch =
                row.category === clientFilter
                || rowId.includes(clientFilter)
                || String(cells.category ?? "").toLowerCase().includes(clientFilter.replace(/_/gu, " "));
              if (!catMatch) return false;
            }
            if (toolName === "review_monthly_billing") {
              const prefixByKind: Record<string, string> = {
                habitual_client: "habitual:",
                recurring_template: "recurring:",
                billable_hours: "hours:",
                billable_expense: "expense:",
                accepted_quote: "quote:",
              };
              const expectedPrefix = prefixByKind[clientFilter] ?? "";
              const kindMatch =
                row.sourceKind === clientFilter || (expectedPrefix !== "" && rowId.startsWith(expectedPrefix));
              if (!kindMatch) return false;
            }
            if (toolName === "review_expenses") {
              if (clientFilter === "duplicates") {
                const isDup =
                  Boolean(row.duplicateCandidateOf)
                  || String(cells.receipt ?? "").includes("DUP");
                if (!isDup) return false;
              }
              if (clientFilter === "no_receipt") {
                const noReceipt =
                  row.receiptProvenance === "not_recorded"
                  || ["Sin dato", "Missing", "Saknas"].includes(String(cells.receipt ?? ""));
                if (!noReceipt) return false;
              }
            }
          }
          if (qNorm) {
            const haystack = JSON.stringify(row).toLowerCase();
            if (!haystack.includes(qNorm)) return false;
          }
          return true;
        });

        const selectedRows =
          checkedSet.size > 0
            ? filtered.filter((row) => typeof row.id === "string" && checkedSet.has(row.id))
            : filtered;

        return { result, selectedRows };
      },
    };
  }

  public async close(): Promise<void> {
    await Promise.allSettled([this.mcpClient.close(), this.mcpServer.close()]);
  }
}
