/**
 * Opt-in MCP Events & Now/Pulse engine coordinated with Frihet-ERP #4574 and FRI-261/262.
 *
 * Design invariants:
 *   - Experimental opt-in only: disabled fail-closed unless
 *     `FRIHET_MCP_EVENTS_EXPERIMENTAL === "true"`.
 *   - Zero network sinks, timers, dynamic execution, console logging, or `node:*`
 *     imports so stdio and Cloudflare Worker runtimes behave identically.
 *   - Lock-screen privacy boundary: monetary amounts, tax IDs (NIF/CIF/NIE/VAT),
 *     IBANs, and emails are redacted unless both `showAmountsOnLockScreen` and
 *     `sessionAuthenticated` are explicitly true (with PII always withheld).
 *   - Strict per-workspace ring buffer isolation with monotonic `evt_seq_<n>`
 *     cursors and fail-closed evicted-cursor detection (`resyncRequired: true`).
 */

import { sha256Hex } from "../telemetry-spans.js";

export const MCP_EVENTS_SPEC_VERSION = "2026-07-28" as const;
export const BRAND_SURFACE_NAME = "Frihet" as const;

export const PULSE_EVENT_TOPICS = [
  "receivables.overdue",
  "receivables.collected",
  "quotes.accepted",
  "quotes.expiring",
  "expenses.missing_receipt",
  "reconciliation.exception",
  "fiscal.deadline_upcoming",
] as const;

export type PulseEventTopic = (typeof PULSE_EVENT_TOPICS)[number];
export type PulseSeverity = "info" | "actionable" | "critical";
export type PulseLocale = "es" | "en" | "sv";

export const VOLUNTARY_DISCONNECTION_COPY = {
  es: "Tiempo libre",
  en: "Free time",
  sv: "Tid för frihet",
} as const;

export class EventOptInDisabledError extends Error {
  constructor(
    message = 'MCP Events & Now/Pulse is disabled. Set FRIHET_MCP_EVENTS_EXPERIMENTAL="true" and opt in explicitly to enable.',
  ) {
    super(message);
    this.name = "EventOptInDisabledError";
  }
}

export function isMcpEventsExperimentalEnabled(
  env: Record<string, string | undefined>,
): boolean {
  return env?.FRIHET_MCP_EVENTS_EXPERIMENTAL === "true";
}

export interface VoluntaryDisconnectionPreferences {
  enabled: boolean;
  quietUntilIso?: string;
  locale?: PulseLocale;
}

export interface PulseSubscriptionPreferences {
  workspaceId: string;
  principalId: string;
  optIn: boolean;
  topics: PulseEventTopic[];
  minSeverity: PulseSeverity;
  showAmountsOnLockScreen: boolean;
  voluntaryDisconnection?: VoluntaryDisconnectionPreferences;
}

export interface PulseRawEventInput {
  workspaceId: string;
  principalId?: string;
  topic: PulseEventTopic;
  severity: PulseSeverity;
  entityId: string;
  stateHash: string;
  occurredAtIso?: string;
  deepLinkUri?: string;
  recordCount?: number;
  title?: string;
  summary?: string;
  notificationText?: string;
  amount?: number;
  total?: number;
  currency?: string;
  formattedAmount?: string;
  clientName?: string;
  clientTaxId?: string;
  iban?: string;
  email?: string;
  lockScreenSurface?: boolean;
  sessionAuthenticated?: boolean;
  metadata?: Record<string, unknown>;
}

export interface PulseFormatOptions {
  showAmountsOnLockScreen: boolean;
  sessionAuthenticated: boolean;
  lockScreenSurface: boolean;
}

export interface PulseStructuredPayload {
  brandSurfaceName: typeof BRAND_SURFACE_NAME;
  specVersion: typeof MCP_EVENTS_SPEC_VERSION;
  topic: PulseEventTopic;
  severity: PulseSeverity;
  entityId: string;
  deepLinkUri: string;
  recordCount: number;
  redacted: boolean;
  amountsVisible: boolean;
  summary: string;
  currency?: string;
  amount?: number;
  total?: number;
  formattedAmount?: string;
  metadata?: Record<string, unknown>;
}

export interface FormattedPulseEventPayload {
  brandSurfaceName: typeof BRAND_SURFACE_NAME;
  specVersion: typeof MCP_EVENTS_SPEC_VERSION;
  topic: PulseEventTopic;
  severity: PulseSeverity;
  entityId: string;
  deepLinkUri: string;
  recordCount: number;
  redacted: boolean;
  amountsVisible: boolean;
  title: string;
  summary: string;
  notificationText: string;
  structuredPayload: PulseStructuredPayload;
}

export interface PulsePlaybookAction {
  recommendedReadTool: string;
  followUpWriteTool?: string;
  requiresConfirmation: boolean;
  title: string;
}

export type CalmSourceStatus = "ready" | "stale" | "error" | "syncing";

export interface CalmSourceState {
  source: string;
  status: CalmSourceStatus;
}

export interface CalmAllClearInput {
  offline: boolean;
  pendingItemsCount: number;
  sources: CalmSourceState[];
}

export interface CalmAllClearResult {
  isAllClearVerified: boolean;
  degradedSources: string[];
  reason: string;
}

export interface PulseDeliveredEvent {
  brandSurfaceName: typeof BRAND_SURFACE_NAME;
  specVersion: typeof MCP_EVENTS_SPEC_VERSION;
  workspaceId: string;
  cursor: string;
  dedupKey: string;
  topic: PulseEventTopic;
  severity: PulseSeverity;
  entityId: string;
  occurredAtIso: string;
  queuedDuringVoluntaryDisconnection: boolean;
  disconnectionLabel?: string;
  payload: FormattedPulseEventPayload;
  playbook: PulsePlaybookAction;
}

export interface PulsePublishResult {
  delivered: boolean;
  deduplicated: boolean;
  queuedDuringVoluntaryDisconnection: boolean;
  delivery?: PulseDeliveredEvent;
  cursor?: string;
}

export interface PulseReplayInput {
  workspaceId: string;
  principalId: string;
  sinceCursor?: string;
  sessionAuthenticated?: boolean;
  lockScreenSurface?: boolean;
}

export interface PulseReplayResult {
  events: PulseDeliveredEvent[];
  nextCursor: string | null;
  cursorExpired: boolean;
  resyncRequired: boolean;
}

export interface McpEventsPulseEngineOptions {
  env: Record<string, string | undefined>;
  maxBufferPerWorkspace?: number;
  nowMs?: () => number;
}

const REDACTED = "[redacted]";
const DEFAULT_MAX_BUFFER_PER_WORKSPACE = 100;
const PULSE_TOPIC_SET: ReadonlySet<string> = new Set(PULSE_EVENT_TOPICS);
const SEVERITY_RANK: Readonly<Record<PulseSeverity, number>> = {
  info: 0,
  actionable: 1,
  critical: 2,
};
const VALID_LOCALES: ReadonlySet<string> = new Set(["es", "en", "sv"]);
const FRIHET_DEEP_LINK_RE = /^frihet:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/u;
const CURSOR_RE = /^evt_seq_([1-9]\d*)$/u;

// PII & monetary redaction patterns (zero-dependency, edge-safe)
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/giu;
const IBAN_RE = /\b[A-Z]{2}\d{2}(?:[\s-]?[A-Z0-9]{4}){2,7}(?:[\s-]?[A-Z0-9]{1,4})?\b/gu;
const NIF_DNI_RE = /\b\d{8}[-\s]?[A-HJ-NP-TV-Z]\b/giu;
const NIE_RE = /\b[XYZ][-\s]?\d{7}[-\s]?[A-HJ-NP-TV-Z]\b/giu;
const CIF_RE = /\b[ABCDEFGHJNPQRSUVW][-\s]?\d{7}[-\s]?[0-9A-J]\b/giu;
const EU_VAT_RE = /\b(?:ES|FR|DE|IT|PT|NL|BE|SE|AT|IE|PL|DK|FI)[-\s]?(?=[A-Z0-9]*\d)[A-Z0-9]{8,12}\b/giu;
const CURRENCY_PREFIX_RE = /(?:€|\$|£|\b(?:EUR|USD|GBP|SEK)\b)\s*-?\d+(?:[.,]\d{3}|\s\d{3}(?!\d)|[.,]\d{1,2})*/giu;
const CURRENCY_SUFFIX_RE = /-?\d+(?:[.,]\d{3}|\s\d{3}(?!\d)|[.,]\d{1,2})*\s*(?:€|\$|£|\b(?:EUR|USD|GBP|SEK|kr)\b)/giu;

const MONEY_KEY_SUFFIXES = [
  "amount",
  "total",
  "subtotal",
  "balance",
  "price",
] as const;

const PII_METADATA_KEYS = new Set([
  "clienttaxid",
  "taxid",
  "nif",
  "cif",
  "nie",
  "dni",
  "vat",
  "vatnumber",
  "vatid",
  "iban",
  "bankaccount",
  "accountnumber",
  "email",
  "clientemail",
  "customeremail",
  "clientname",
  "customername",
  "vendorname",
]);

function isMoneyMetadataKey(normalized: string): boolean {
  return MONEY_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function normalizeMetadataKey(key: string): string {
  return key.replace(/[^a-z0-9]/giu, "").toLowerCase();
}

function assertNonEmptyId(value: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function assertValidTopic(topic: PulseEventTopic): PulseEventTopic {
  if (!PULSE_TOPIC_SET.has(topic)) {
    throw new RangeError(`Unsupported Pulse event topic: ${String(topic)}`);
  }
  return topic;
}

function assertValidSeverity(severity: PulseSeverity): PulseSeverity {
  if (!(severity in SEVERITY_RANK)) {
    throw new RangeError(`Unsupported Pulse severity: ${String(severity)}`);
  }
  return severity;
}

function resolveDeepLinkUri(
  deepLinkUri: string | undefined,
  topic: PulseEventTopic,
  entityId: string,
): string {
  if (deepLinkUri === undefined) {
    return `frihet://pulse/${topic}/${encodeURIComponent(entityId)}`;
  }
  if (typeof deepLinkUri !== "string" || !FRIHET_DEEP_LINK_RE.test(deepLinkUri)) {
    throw new Error("deepLinkUri must use the frihet:// scheme");
  }
  return deepLinkUri;
}

function defaultTopicTitle(topic: PulseEventTopic): string {
  switch (topic) {
    case "receivables.overdue":
      return "Overdue invoice update";
    case "receivables.collected":
      return "Payment collected";
    case "quotes.accepted":
      return "Quote accepted";
    case "quotes.expiring":
      return "Quote expiring soon";
    case "expenses.missing_receipt":
      return "Expense missing receipt";
    case "reconciliation.exception":
      return "Bank reconciliation exception";
    case "fiscal.deadline_upcoming":
      return "Upcoming fiscal deadline";
  }
}

function defaultAnonymizedSummary(topic: PulseEventTopic, recordCount: number): string {
  const countLabel = recordCount === 1 ? "1 item" : `${recordCount} items`;
  switch (topic) {
    case "receivables.overdue":
      return `${countLabel} overdue for collection review`;
    case "receivables.collected":
      return `${countLabel} marked as collected`;
    case "quotes.accepted":
      return `${countLabel} accepted and ready for draft review`;
    case "quotes.expiring":
      return `${countLabel} approaching quote expiration`;
    case "expenses.missing_receipt":
      return `${countLabel} missing receipt attachment`;
    case "reconciliation.exception":
      return `${countLabel} flagged for reconciliation review`;
    case "fiscal.deadline_upcoming":
      return `${countLabel} approaching fiscal deadline`;
  }
}

function scrubExactValue(text: string, value: string | undefined): string {
  if (!value || value.trim().length === 0) return text;
  const trimmed = value.trim();
  let next = text.split(trimmed).join(REDACTED);
  const compact = trimmed.replace(/[\s-]+/gu, "");
  if (compact.length >= 6 && compact !== trimmed) {
    next = next.split(compact).join(REDACTED);
  }
  return next;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function scrubNumericAmounts(
  text: string,
  numbers: ReadonlyArray<number | undefined>,
  recordCount: number,
): string {
  let result = text.replace(CURRENCY_PREFIX_RE, REDACTED).replace(CURRENCY_SUFFIX_RE, REDACTED);
  for (const num of numbers) {
    if (typeof num !== "number" || !Number.isFinite(num)) continue;
    if (num === recordCount && Number.isInteger(num) && Math.abs(num) < 100) continue;
    const candidates = new Set<string>([
      String(num),
      num.toFixed(2),
      num.toFixed(2).replace(".", ","),
      num.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
      num.toLocaleString("es-ES", { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
    ]);
    for (const candidate of candidates) {
      if (candidate.length < 2) continue;
      if (candidate === String(recordCount) && Math.abs(num) < 100) continue;
      const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(candidate)}(?![A-Za-z0-9_])`, "gu");
      result = result.replace(pattern, REDACTED);
    }
  }
  return result;
}

function redactPulseText(
  rawText: string,
  event: PulseRawEventInput,
  redactMonetary: boolean,
  recordCount: number,
): string {
  let text = rawText;

  // Always scrub direct PII values and pattern matches (NIF/CIF/NIE/VAT, IBAN, email)
  text = scrubExactValue(text, event.clientTaxId);
  text = scrubExactValue(text, event.iban);
  text = scrubExactValue(text, event.email);
  text = text
    .replace(EMAIL_RE, REDACTED)
    .replace(IBAN_RE, REDACTED)
    .replace(EU_VAT_RE, REDACTED)
    .replace(CIF_RE, REDACTED)
    .replace(NIE_RE, REDACTED)
    .replace(NIF_DNI_RE, REDACTED);

  if (redactMonetary) {
    text = scrubExactValue(text, event.formattedAmount);
    text = scrubExactValue(text, event.clientName);
    text = scrubNumericAmounts(text, [event.amount, event.total], recordCount);
  }

  return text;
}

function sanitizeMetadata(
  metadata: Record<string, unknown> | undefined,
  event: PulseRawEventInput,
  redactMonetary: boolean,
  recordCount: number,
  depth = 0,
): Record<string, unknown> | undefined {
  if (!metadata || depth > 8) return undefined;
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    const normalized = normalizeMetadataKey(key);
    const isMoneyKey = isMoneyMetadataKey(normalized);
    if (PII_METADATA_KEYS.has(normalized) || (isMoneyKey && redactMonetary)) {
      continue;
    }
    if (typeof value === "string") {
      output[key] = redactPulseText(value, event, redactMonetary, recordCount);
    } else if (typeof value === "number" || typeof value === "boolean" || value === null) {
      output[key] = value;
    } else if (Array.isArray(value)) {
      output[key] = value.map((item) => {
        if (typeof item === "string") {
          return redactPulseText(item, event, redactMonetary, recordCount);
        }
        if (item !== null && typeof item === "object" && !Array.isArray(item)) {
          return sanitizeMetadata(
            item as Record<string, unknown>,
            event,
            redactMonetary,
            recordCount,
            depth + 1,
          );
        }
        return item;
      });
    } else if (typeof value === "object") {
      output[key] = sanitizeMetadata(
        value as Record<string, unknown>,
        event,
        redactMonetary,
        recordCount,
        depth + 1,
      );
    }
  }
  return output;
}

export function createDefaultPulsePreferences(
  workspaceId: string,
  principalId: string,
): PulseSubscriptionPreferences {
  const safeWorkspaceId = assertNonEmptyId(workspaceId, "workspaceId");
  const safePrincipalId = assertNonEmptyId(principalId, "principalId");
  return {
    workspaceId: safeWorkspaceId,
    principalId: safePrincipalId,
    optIn: false,
    topics: [...PULSE_EVENT_TOPICS],
    minSeverity: "actionable",
    showAmountsOnLockScreen: false,
    voluntaryDisconnection: {
      enabled: false,
    },
  };
}

export function formatPulseEventPayload(
  event: PulseRawEventInput,
  options: PulseFormatOptions,
): FormattedPulseEventPayload {
  const topic = assertValidTopic(event.topic);
  const severity = assertValidSeverity(event.severity);
  const entityId = assertNonEmptyId(event.entityId, "entityId");
  const deepLinkUri = resolveDeepLinkUri(event.deepLinkUri, topic, entityId);
  const recordCount =
    event.recordCount === undefined
      ? 1
      : Number.isInteger(event.recordCount) && event.recordCount >= 0
        ? event.recordCount
        : (() => {
            throw new RangeError("recordCount must be a non-negative integer");
          })();

  // Fail-closed: monetary values are only exposed when BOTH showAmountsOnLockScreen
  // and sessionAuthenticated are explicitly true. Lock-screen surfaces with either
  // flag false always force full monetary & PII redaction.
  const lockScreenRedactionRequired =
    options.lockScreenSurface === true &&
    (!options.showAmountsOnLockScreen || !options.sessionAuthenticated);
  const amountsVisible =
    !lockScreenRedactionRequired &&
    options.showAmountsOnLockScreen === true &&
    options.sessionAuthenticated === true;
  const redactMonetary = !amountsVisible;

  const baseTitle = event.title?.trim() ? event.title.trim() : defaultTopicTitle(topic);
  const title = redactPulseText(baseTitle, event, redactMonetary, recordCount);

  const fallbackSummary = defaultAnonymizedSummary(topic, recordCount);
  const rawSummary = event.summary?.trim() ? event.summary.trim() : fallbackSummary;
  const summary = redactPulseText(rawSummary, event, redactMonetary, recordCount);

  let rawNotificationText = event.notificationText?.trim()
    ? event.notificationText.trim()
    : summary;
  if (amountsVisible && !event.notificationText?.trim()) {
    const amountDisplay =
      event.formattedAmount ??
      (typeof event.amount === "number"
        ? `${event.amount.toFixed(2)} ${event.currency ?? "EUR"}`
        : typeof event.total === "number"
          ? `${event.total.toFixed(2)} ${event.currency ?? "EUR"}`
          : undefined);
    if (amountDisplay && !rawNotificationText.includes(amountDisplay)) {
      rawNotificationText = `${rawNotificationText} (${amountDisplay})`;
    }
  }
  const notificationText = redactPulseText(
    rawNotificationText,
    event,
    redactMonetary,
    recordCount,
  );

  const sanitizedMetadata = sanitizeMetadata(
    event.metadata,
    event,
    redactMonetary,
    recordCount,
  );

  const structuredPayload: PulseStructuredPayload = {
    brandSurfaceName: BRAND_SURFACE_NAME,
    specVersion: MCP_EVENTS_SPEC_VERSION,
    topic,
    severity,
    entityId,
    deepLinkUri,
    recordCount,
    redacted: redactMonetary,
    amountsVisible,
    summary,
    ...(amountsVisible && event.currency ? { currency: event.currency } : {}),
    ...(amountsVisible && typeof event.amount === "number" ? { amount: event.amount } : {}),
    ...(amountsVisible && typeof event.total === "number" ? { total: event.total } : {}),
    ...(amountsVisible && event.formattedAmount
      ? { formattedAmount: event.formattedAmount }
      : {}),
    ...(sanitizedMetadata && Object.keys(sanitizedMetadata).length > 0
      ? { metadata: sanitizedMetadata }
      : {}),
  };

  return {
    brandSurfaceName: BRAND_SURFACE_NAME,
    specVersion: MCP_EVENTS_SPEC_VERSION,
    topic,
    severity,
    entityId,
    deepLinkUri,
    recordCount,
    redacted: redactMonetary,
    amountsVisible,
    title,
    summary,
    notificationText,
    structuredPayload,
  };
}

export function mapPulseTopicToPlaybookAction(
  topic: PulseEventTopic,
): PulsePlaybookAction {
  const validTopic = assertValidTopic(topic);
  switch (validTopic) {
    case "receivables.overdue":
      return {
        recommendedReadTool: "review_today",
        followUpWriteTool: "get_invoice_payment_link",
        requiresConfirmation: false,
        title: "Review overdue receivables and optionally prepare payment link",
      };
    case "receivables.collected":
      return {
        recommendedReadTool: "review_today",
        requiresConfirmation: false,
        title: "Review collected payment summary",
      };
    case "quotes.accepted":
      return {
        recommendedReadTool: "get_quote",
        followUpWriteTool: "convert_quote_to_invoice_draft",
        requiresConfirmation: true,
        title: "Inspect accepted quote before confirming draft invoice conversion",
      };
    case "quotes.expiring":
      return {
        recommendedReadTool: "list_quotes",
        followUpWriteTool: "send_quote",
        requiresConfirmation: true,
        title: "Inspect expiring quote before confirming follow-up send",
      };
    case "expenses.missing_receipt":
      return {
        recommendedReadTool: "review_expenses",
        requiresConfirmation: false,
        title: "Review expenses missing receipt documentation",
      };
    case "reconciliation.exception":
      return {
        recommendedReadTool: "review_reconciliation",
        requiresConfirmation: false,
        title: "Review bank reconciliation exception",
      };
    case "fiscal.deadline_upcoming":
      return {
        recommendedReadTool: "get_quarterly_taxes",
        requiresConfirmation: false,
        title: "Review upcoming fiscal deadline obligations",
      };
  }
}

export function evaluateCalmAllClearState(
  input: CalmAllClearInput,
): CalmAllClearResult {
  const degradedSources = input.sources
    .filter((entry) => entry.status !== "ready")
    .map((entry) => entry.source);

  if (input.offline) {
    return {
      isAllClearVerified: false,
      degradedSources,
      reason: "Offline: calm all-clear state cannot be verified without live connectivity.",
    };
  }

  if (input.sources.length === 0) {
    return {
      isAllClearVerified: false,
      degradedSources,
      reason: "No verification sources reported; calm all-clear state cannot be verified.",
    };
  }

  if (degradedSources.length > 0) {
    return {
      isAllClearVerified: false,
      degradedSources,
      reason: `Degraded sources (${degradedSources.join(", ")}) prevent verified all-clear state.`,
    };
  }

  if (!Number.isInteger(input.pendingItemsCount) || input.pendingItemsCount !== 0) {
    return {
      isAllClearVerified: false,
      degradedSources,
      reason:
        input.pendingItemsCount > 0
          ? `${input.pendingItemsCount} pending actionable item(s) remain.`
          : "Invalid pending item count prevents verified all-clear state.",
    };
  }

  return {
    isAllClearVerified: true,
    degradedSources: [],
    reason: "All sources ready and zero pending actionable items verified.",
  };
}

interface BufferedWorkspaceEntry {
  seq: number;
  targetPrincipalId?: string;
  rawEvent: PulseRawEventInput;
  event: PulseDeliveredEvent;
}

interface WorkspaceEventState {
  seq: number;
  buffer: BufferedWorkspaceEntry[];
  seenDedupKeys: Set<string>;
  preferencesByPrincipal: Map<string, PulseSubscriptionPreferences>;
}

function clonePreferences(
  prefs: PulseSubscriptionPreferences,
): PulseSubscriptionPreferences {
  return {
    workspaceId: prefs.workspaceId,
    principalId: prefs.principalId,
    optIn: prefs.optIn,
    topics: [...prefs.topics],
    minSeverity: prefs.minSeverity,
    showAmountsOnLockScreen: prefs.showAmountsOnLockScreen,
    ...(prefs.voluntaryDisconnection
      ? {
          voluntaryDisconnection: {
            enabled: prefs.voluntaryDisconnection.enabled,
            ...(prefs.voluntaryDisconnection.quietUntilIso !== undefined
              ? { quietUntilIso: prefs.voluntaryDisconnection.quietUntilIso }
              : {}),
            ...(prefs.voluntaryDisconnection.locale !== undefined
              ? { locale: prefs.voluntaryDisconnection.locale }
              : {}),
          },
        }
      : {}),
  };
}

function isVoluntaryDisconnectionActive(
  prefs: PulseSubscriptionPreferences,
  nowMsValue: number,
): boolean {
  const vd = prefs.voluntaryDisconnection;
  if (!vd || vd.enabled !== true) return false;
  if (vd.quietUntilIso === undefined) return true;
  const quietUntilMs = Date.parse(vd.quietUntilIso);
  if (Number.isNaN(quietUntilMs)) return false;
  return nowMsValue < quietUntilMs;
}

export class McpEventsPulseEngine {
  private readonly env: Record<string, string | undefined>;
  private readonly maxBufferPerWorkspace: number;
  private readonly nowMs: () => number;
  private readonly workspaces = new Map<string, WorkspaceEventState>();

  constructor(options: McpEventsPulseEngineOptions) {
    this.env = options.env;
    const maxBuf = options.maxBufferPerWorkspace ?? DEFAULT_MAX_BUFFER_PER_WORKSPACE;
    if (!Number.isInteger(maxBuf) || maxBuf < 1) {
      throw new RangeError("maxBufferPerWorkspace must be a positive integer");
    }
    this.maxBufferPerWorkspace = maxBuf;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private assertExperimentalEnabled(): void {
    if (!isMcpEventsExperimentalEnabled(this.env)) {
      throw new EventOptInDisabledError();
    }
  }

  private getOrCreateWorkspace(workspaceId: string): WorkspaceEventState {
    let state = this.workspaces.get(workspaceId);
    if (!state) {
      state = {
        seq: 0,
        buffer: [],
        seenDedupKeys: new Set<string>(),
        preferencesByPrincipal: new Map<string, PulseSubscriptionPreferences>(),
      };
      this.workspaces.set(workspaceId, state);
    }
    return state;
  }

  setPreferences(prefs: PulseSubscriptionPreferences): PulseSubscriptionPreferences {
    this.assertExperimentalEnabled();
    const workspaceId = assertNonEmptyId(prefs.workspaceId, "workspaceId");
    const principalId = assertNonEmptyId(prefs.principalId, "principalId");
    assertValidSeverity(prefs.minSeverity);

    const normalizedTopics: PulseEventTopic[] = [];
    const seenTopics = new Set<PulseEventTopic>();
    for (const topic of prefs.topics) {
      const valid = assertValidTopic(topic);
      if (!seenTopics.has(valid)) {
        seenTopics.add(valid);
        normalizedTopics.push(valid);
      }
    }

    let normalizedVd: VoluntaryDisconnectionPreferences | undefined;
    if (prefs.voluntaryDisconnection) {
      const { enabled, quietUntilIso, locale } = prefs.voluntaryDisconnection;
      if (quietUntilIso !== undefined && Number.isNaN(Date.parse(quietUntilIso))) {
        throw new Error("voluntaryDisconnection.quietUntilIso must be a valid ISO timestamp");
      }
      if (locale !== undefined && !VALID_LOCALES.has(locale)) {
        throw new RangeError(`Unsupported voluntaryDisconnection locale: ${String(locale)}`);
      }
      normalizedVd = {
        enabled: Boolean(enabled),
        ...(quietUntilIso !== undefined ? { quietUntilIso } : {}),
        ...(locale !== undefined ? { locale } : {}),
      };
    }

    const stored: PulseSubscriptionPreferences = {
      workspaceId,
      principalId,
      optIn: Boolean(prefs.optIn),
      topics: normalizedTopics,
      minSeverity: prefs.minSeverity,
      showAmountsOnLockScreen: Boolean(prefs.showAmountsOnLockScreen),
      ...(normalizedVd ? { voluntaryDisconnection: normalizedVd } : {}),
    };

    const state = this.getOrCreateWorkspace(workspaceId);
    state.preferencesByPrincipal.set(principalId, stored);
    return clonePreferences(stored);
  }

  publish(event: PulseRawEventInput): PulsePublishResult {
    this.assertExperimentalEnabled();
    const workspaceId = assertNonEmptyId(event.workspaceId, "workspaceId");
    const topic = assertValidTopic(event.topic);
    const severity = assertValidSeverity(event.severity);
    const entityId = assertNonEmptyId(event.entityId, "entityId");
    const stateHash = assertNonEmptyId(event.stateHash, "stateHash");

    const state = this.workspaces.get(workspaceId);
    if (!state) {
      return {
        delivered: false,
        deduplicated: false,
        queuedDuringVoluntaryDisconnection: false,
      };
    }

    let matchingPrefs: PulseSubscriptionPreferences[];
    if (event.principalId !== undefined) {
      const targetId = assertNonEmptyId(event.principalId, "principalId");
      const pref = state.preferencesByPrincipal.get(targetId);
      matchingPrefs =
        pref
        && pref.optIn === true
        && pref.topics.includes(topic)
        && SEVERITY_RANK[severity] >= SEVERITY_RANK[pref.minSeverity]
          ? [pref]
          : [];
    } else {
      matchingPrefs = [...state.preferencesByPrincipal.values()].filter(
        (pref) =>
          pref.optIn === true
          && pref.topics.includes(topic)
          && SEVERITY_RANK[severity] >= SEVERITY_RANK[pref.minSeverity],
      );
    }

    if (matchingPrefs.length === 0) {
      return {
        delivered: false,
        deduplicated: false,
        queuedDuringVoluntaryDisconnection: false,
      };
    }

    const dedupKey = sha256Hex(
      JSON.stringify([workspaceId, topic, entityId, stateHash]),
    );
    if (state.seenDedupKeys.has(dedupKey)) {
      return {
        delivered: false,
        deduplicated: true,
        queuedDuringVoluntaryDisconnection: false,
      };
    }
    state.seenDedupKeys.add(dedupKey);
    const maxDedupEntries = Math.max(this.maxBufferPerWorkspace * 10, 1000);
    while (state.seenDedupKeys.size > maxDedupEntries) {
      const oldestKey = state.seenDedupKeys.values().next().value;
      if (oldestKey === undefined) break;
      state.seenDedupKeys.delete(oldestKey);
    }

    const currentNowMs = this.nowMs();
    const quietStates = matchingPrefs.map((pref) =>
      isVoluntaryDisconnectionActive(pref, currentNowMs),
    );
    const queuedDuringVoluntaryDisconnection =
      severity !== "critical" && quietStates.every(Boolean);

    const locale =
      matchingPrefs.find((pref) => pref.voluntaryDisconnection?.locale)?.voluntaryDisconnection
        ?.locale ?? "es";
    const disconnectionLabel = queuedDuringVoluntaryDisconnection
      ? VOLUNTARY_DISCONNECTION_COPY[locale]
      : undefined;

    const showAmountsOnLockScreen = matchingPrefs.every(
      (pref) => pref.showAmountsOnLockScreen === true,
    );
    const formattedPayload = formatPulseEventPayload(event, {
      showAmountsOnLockScreen,
      sessionAuthenticated: event.sessionAuthenticated === true,
      lockScreenSurface: event.lockScreenSurface ?? true,
    });

    state.seq += 1;
    const cursor = `evt_seq_${state.seq}`;
    const occurredAtIso =
      event.occurredAtIso ?? new Date(currentNowMs).toISOString();

    const deliveredEvent: PulseDeliveredEvent = {
      brandSurfaceName: BRAND_SURFACE_NAME,
      specVersion: MCP_EVENTS_SPEC_VERSION,
      workspaceId,
      cursor,
      dedupKey,
      topic,
      severity,
      entityId,
      occurredAtIso,
      queuedDuringVoluntaryDisconnection,
      ...(disconnectionLabel ? { disconnectionLabel } : {}),
      payload: formattedPayload,
      playbook: mapPulseTopicToPlaybookAction(topic),
    };

    if (state.buffer.length >= this.maxBufferPerWorkspace) {
      state.buffer.shift();
    }
    state.buffer.push({
      seq: state.seq,
      targetPrincipalId: event.principalId?.trim(),
      rawEvent: event,
      event: deliveredEvent,
    });

    if (queuedDuringVoluntaryDisconnection) {
      return {
        delivered: false,
        deduplicated: false,
        queuedDuringVoluntaryDisconnection: true,
        cursor,
      };
    }

    return {
      delivered: true,
      deduplicated: false,
      queuedDuringVoluntaryDisconnection: false,
      delivery: deliveredEvent,
      cursor,
    };
  }

  replaySinceCursor(input: PulseReplayInput): PulseReplayResult {
    this.assertExperimentalEnabled();
    const workspaceId = assertNonEmptyId(input.workspaceId, "workspaceId");
    const principalId = assertNonEmptyId(input.principalId, "principalId");

    const state = this.workspaces.get(workspaceId);
    if (!state) {
      return {
        events: [],
        nextCursor: null,
        cursorExpired: false,
        resyncRequired: false,
      };
    }

    const prefs = state.preferencesByPrincipal.get(principalId);
    if (!prefs || prefs.optIn !== true) {
      return {
        events: [],
        nextCursor: null,
        cursorExpired: false,
        resyncRequired: false,
      };
    }

    if (state.buffer.length === 0) {
      if (input.sinceCursor !== undefined) {
        return {
          events: [],
          nextCursor: null,
          cursorExpired: true,
          resyncRequired: true,
        };
      }
      return {
        events: [],
        nextCursor: null,
        cursorExpired: false,
        resyncRequired: false,
      };
    }

    const oldestSeq = state.buffer[0].seq;
    const latestSeq = state.buffer[state.buffer.length - 1].seq;
    const latestCursor = `evt_seq_${latestSeq}`;

    let minExclusiveSeq = 0;
    if (input.sinceCursor !== undefined) {
      const match = CURSOR_RE.exec(input.sinceCursor);
      if (!match) {
        return {
          events: [],
          nextCursor: latestCursor,
          cursorExpired: true,
          resyncRequired: true,
        };
      }
      const requestedSeq = Number(match[1]);
      if (!Number.isSafeInteger(requestedSeq) || requestedSeq > latestSeq || requestedSeq < oldestSeq - 1) {
        return {
          events: [],
          nextCursor: latestCursor,
          cursorExpired: true,
          resyncRequired: true,
        };
      }
      minExclusiveSeq = requestedSeq;
    }

    const replaySessionAuthenticated = input.sessionAuthenticated === true;
    const replayLockScreenSurface = input.lockScreenSurface ?? true;

    const events = state.buffer
      .filter(
        (entry) =>
          entry.seq > minExclusiveSeq
          && (!entry.targetPrincipalId || entry.targetPrincipalId === principalId)
          && prefs.topics.includes(entry.event.topic)
          && SEVERITY_RANK[entry.event.severity] >= SEVERITY_RANK[prefs.minSeverity],
      )
      .map((entry) => ({
        ...entry.event,
        payload: formatPulseEventPayload(entry.rawEvent, {
          showAmountsOnLockScreen: prefs.showAmountsOnLockScreen === true,
          sessionAuthenticated: replaySessionAuthenticated,
          lockScreenSurface: replayLockScreenSurface,
        }),
      }));

    return {
      events,
      nextCursor: latestCursor,
      cursorExpired: false,
      resyncRequired: false,
    };
  }
}
