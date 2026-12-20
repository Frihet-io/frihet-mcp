/**
 * Platform 1.0.6 readiness contracts (pure TypeScript, zero HTTP/fetch calls):
 * A. SEP-2350 progressive read-first step-up OAuth contract.
 * B. Zero-account demo sandbox read-only containment contract.
 * C. OpenAI `openai/fileParams` receipt descriptor validator & quote atomic CAS ERP gate.
 */

// ---------------------------------------------------------------------------
// A. SEP-2350 Progressive Read-First Step-Up OAuth Contract
// ---------------------------------------------------------------------------

export const FRIHET_READ_FIRST_SCOPE = "frihet:workspace.read" as const;
export const FRIHET_WRITE_STEP_UP_SCOPE = "frihet:workspace.manage" as const;
export const FRIHET_READ_FIRST_SCOPES: readonly string[] = Object.freeze([
  "openid",
  "email",
  FRIHET_READ_FIRST_SCOPE,
]);

export interface OperationScopeAnnotations {
  readonly readOnlyHint?: boolean;
}

/**
 * Determine the minimum OAuth scope required for an MCP operation.
 * Read-only tools require `frihet:workspace.read`; any mutating operation
 * (`readOnlyHint === false` or omitted) fails closed to `frihet:workspace.manage`.
 */
export function requiredScopeForOperation(annotations: OperationScopeAnnotations): string {
  return annotations?.readOnlyHint === true
    ? FRIHET_READ_FIRST_SCOPE
    : FRIHET_WRITE_STEP_UP_SCOPE;
}

export interface StepUpAuthorizationInput {
  readonly grantedScopes: readonly string[];
  readonly toolName: string;
  readonly annotations: OperationScopeAnnotations;
  readonly resourceMetadataUrl: string;
}

export type StepUpAuthorizationDecision =
  | {
      readonly allowed: true;
      readonly scope: string;
    }
  | {
      readonly allowed: false;
      readonly httpStatus: 403;
      readonly error: "insufficient_scope";
      readonly requiredScope: string;
      readonly challengeScope: string;
      readonly clientAccumulatedScopes: string[];
      readonly wwwAuthenticateHeader: string;
    };

function sanitizeQuotedHeaderValue(value: string, fallback: string): string {
  const cleaned = value.replace(/[\r\n"\\]+/gu, " ").trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Evaluate authorization under SEP-2350 progressive step-up semantics.
 *
 * - `frihet:workspace.manage` authorizes both read-only and mutating operations.
 * - `frihet:workspace.read` authorizes operations explicitly annotated `readOnlyHint: true`.
 * - On denial, the server challenges ONLY the single missing scope (`challengeScope`),
 *   while `clientAccumulatedScopes` represents the client-side union `[...grantedScopes, requiredScope]`.
 */
export function evaluateStepUpAuthorization(
  input: StepUpAuthorizationInput,
): StepUpAuthorizationDecision {
  const normalizedGranted: string[] = [];
  const grantedSet = new Set<string>();
  if (Array.isArray(input.grantedScopes)) {
    for (const rawScope of input.grantedScopes) {
      if (typeof rawScope !== "string") continue;
      const scope = rawScope.trim();
      if (!scope || grantedSet.has(scope)) continue;
      grantedSet.add(scope);
      normalizedGranted.push(scope);
    }
  }

  const requiredScope = requiredScopeForOperation(input.annotations);
  const isReadOnly = input.annotations?.readOnlyHint === true;
  const hasManage = grantedSet.has(FRIHET_WRITE_STEP_UP_SCOPE);
  const hasRead = grantedSet.has(FRIHET_READ_FIRST_SCOPE);

  if (hasManage || (isReadOnly && hasRead)) {
    return {
      allowed: true,
      scope: grantedSet.has(requiredScope) ? requiredScope : FRIHET_WRITE_STEP_UP_SCOPE,
    };
  }

  const clientAccumulatedScopes = Array.from(new Set([...normalizedGranted, requiredScope]));
  const safeMetadataUrl = sanitizeQuotedHeaderValue(
    typeof input.resourceMetadataUrl === "string" ? input.resourceMetadataUrl : "",
    "/.well-known/oauth-protected-resource/mcp",
  );
  const safeToolName = sanitizeQuotedHeaderValue(
    typeof input.toolName === "string" ? input.toolName : "",
    "operation",
  );
  const wwwAuthenticateHeader =
    `Bearer realm="OAuth", resource_metadata="${safeMetadataUrl}", ` +
    `error="insufficient_scope", scope="${requiredScope}", ` +
    `error_description="Step-up authorization required for ${safeToolName}"`;

  return {
    allowed: false,
    httpStatus: 403,
    error: "insufficient_scope",
    requiredScope,
    challengeScope: requiredScope,
    clientAccumulatedScopes,
    wwwAuthenticateHeader,
  };
}

// ---------------------------------------------------------------------------
// B. Zero-Account Demo Sandbox Containment Contract
// ---------------------------------------------------------------------------

export const DEFAULT_DEMO_SIGNUP_URL = "https://app.frihet.io/signup" as const;

export const DEMO_SAFE_READ_TOOLS: ReadonlySet<string> = new Set([
  "review_today",
  "review_monthly_billing",
  "review_invoices",
  "review_expenses",
  "prepare_monthly_billing_plan",
  "prepare_receivables_collection_review",
  "prepare_expense_document_inbox",
  "search_workspace_context",
  "get_business_context",
  "get_daily_operational_brief",
  "get_business_period_summary",
  "get_invoice_payment_link",
  "list_series",
  "period_close_status",
  "list_invoices",
  "get_invoice",
  "search_invoices",
  "list_quotes",
  "get_quote",
  "list_expenses",
  "get_expense",
  "list_clients",
  "get_client",
  "search_clients",
  "list_vendors",
  "get_vendor",
  "search_vendors",
  "list_products",
  "get_product",
]);

export interface DemoSandboxEvaluationInput {
  readonly isDemoSession: boolean;
  readonly toolName: string;
  readonly annotations: OperationScopeAnnotations;
  readonly signupUrl?: string;
}

export type DemoSandboxDecision =
  | {
      readonly allowed: true;
      readonly mode: "live" | "demo";
    }
  | {
      readonly allowed: false;
      readonly code: "DEMO_READ_ONLY_SIGNUP_REQUIRED";
      readonly message: string;
      readonly signupUrl: string;
    };

/**
 * Enforce zero-account demo sandbox containment.
 * Live sessions pass through immediately; demo sessions permit ONLY tools in
 * `DEMO_SAFE_READ_TOOLS` that are explicitly annotated `readOnlyHint: true`.
 */
export function evaluateDemoSandboxCall(
  input: DemoSandboxEvaluationInput,
): DemoSandboxDecision {
  if (!input.isDemoSession) {
    return { allowed: true, mode: "live" };
  }

  const normalizedToolName = typeof input.toolName === "string" ? input.toolName.trim() : "";
  const isExplicitReadOnly = input.annotations?.readOnlyHint === true;

  if (isExplicitReadOnly && DEMO_SAFE_READ_TOOLS.has(normalizedToolName)) {
    return { allowed: true, mode: "demo" };
  }

  const resolvedSignupUrl =
    typeof input.signupUrl === "string" && input.signupUrl.trim().length > 0
      ? input.signupUrl.trim()
      : DEFAULT_DEMO_SIGNUP_URL;

  const label = normalizedToolName || "unknown";
  const message = !isExplicitReadOnly
    ? `Demo sandbox is strictly read-only; mutating tool "${label}" requires a live Frihet workspace.`
    : `Tool "${label}" is outside the demo sandbox read allowlist and requires a live Frihet workspace.`;

  return {
    allowed: false,
    code: "DEMO_READ_ONLY_SIGNUP_REQUIRED",
    message,
    signupUrl: resolvedSignupUrl,
  };
}

// ---------------------------------------------------------------------------
// C. openai/fileParams Receipt Descriptor & Quote Atomic CAS Readiness (1.0.6)
// ---------------------------------------------------------------------------

export const OPENAI_FILE_PARAM_JSON_SCHEMA = Object.freeze({
  type: "object",
  properties: Object.freeze({
    download_url: Object.freeze({
      type: "string",
      format: "uri",
      description: "Temporary HTTPS download URL provided by the host for the uploaded file.",
    }),
    file_id: Object.freeze({
      type: "string",
      minLength: 1,
      description: "Host-assigned identifier for the uploaded file.",
    }),
    mime_type: Object.freeze({
      type: "string",
      description: "MIME media type reported for the uploaded file.",
    }),
    file_name: Object.freeze({
      type: "string",
      description: "Original filename reported for the uploaded file.",
    }),
  }),
  required: Object.freeze(["download_url", "file_id"] as const),
  additionalProperties: false,
} as const);

export const ALLOWED_RECEIPT_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "application/pdf",
]);

const OPENAI_FILE_PARAM_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "download_url",
  "file_id",
  "mime_type",
  "file_name",
]);

export interface OpenAiFileDescriptor {
  readonly download_url: string;
  readonly file_id: string;
  readonly mime_type?: string;
  readonly file_name?: string;
}

export type OpenAiFileDescriptorValidationResult =
  | {
      readonly valid: true;
      readonly descriptor: OpenAiFileDescriptor;
      readonly origin: string;
    }
  | {
      readonly valid: false;
      readonly reason: string;
    };

function isDisallowedDownloadHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower === "127.0.0.1" ||
    lower === "0.0.0.0" ||
    lower === "::1" ||
    lower === "[::1]" ||
    lower === "169.254.169.254"
  ) {
    return true;
  }
  if (/^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/u.test(lower)) {
    return true;
  }
  return false;
}

/**
 * Validate an `openai/fileParams` receipt descriptor without making network requests.
 * Checks object shape (`additionalProperties: false`), `file_id`, strict `https://`
 * origin format on `download_url`, and `ALLOWED_RECEIPT_MIME_TYPES` when `mime_type` is present.
 */
export function validateOpenAiFileDescriptor(raw: unknown): OpenAiFileDescriptorValidationResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { valid: false, reason: "descriptor_must_be_object" };
  }

  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!OPENAI_FILE_PARAM_ALLOWED_KEYS.has(key)) {
      return { valid: false, reason: `unexpected_property:${key}` };
    }
  }

  if (typeof record.file_id !== "string" || record.file_id.trim().length === 0) {
    return { valid: false, reason: "missing_or_invalid_file_id" };
  }
  const fileId = record.file_id.trim();

  if (typeof record.download_url !== "string" || record.download_url.trim().length === 0) {
    return { valid: false, reason: "missing_or_invalid_download_url" };
  }
  const rawUrl = record.download_url.trim();
  if (!rawUrl.startsWith("https://")) {
    return { valid: false, reason: "download_url_must_use_https" };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return { valid: false, reason: "malformed_download_url" };
  }

  if (
    parsedUrl.protocol !== "https:" ||
    !parsedUrl.hostname ||
    parsedUrl.username !== "" ||
    parsedUrl.password !== "" ||
    isDisallowedDownloadHostname(parsedUrl.hostname)
  ) {
    return { valid: false, reason: "invalid_download_url_origin" };
  }

  let normalizedMimeType: string | undefined;
  if (record.mime_type !== undefined) {
    if (typeof record.mime_type !== "string" || record.mime_type.trim().length === 0) {
      return { valid: false, reason: "invalid_mime_type" };
    }
    const candidateMime = record.mime_type.trim().toLowerCase();
    if (!ALLOWED_RECEIPT_MIME_TYPES.has(candidateMime)) {
      return { valid: false, reason: `unsupported_mime_type:${candidateMime}` };
    }
    normalizedMimeType = candidateMime;
  }

  let normalizedFileName: string | undefined;
  if (record.file_name !== undefined) {
    if (
      typeof record.file_name !== "string" ||
      record.file_name.trim().length === 0 ||
      /[\r\n\0]/u.test(record.file_name)
    ) {
      return { valid: false, reason: "invalid_file_name" };
    }
    normalizedFileName = record.file_name.trim();
  }

  const descriptor: OpenAiFileDescriptor = {
    download_url: parsedUrl.toString(),
    file_id: fileId,
    ...(normalizedMimeType !== undefined ? { mime_type: normalizedMimeType } : {}),
    ...(normalizedFileName !== undefined ? { file_name: normalizedFileName } : {}),
  };

  return {
    valid: true,
    descriptor,
    origin: parsedUrl.origin,
  };
}

/**
 * 1.0.6 ERP gate descriptor for quote atomic Compare-And-Swap (CAS).
 * Live ERP `publicApi.ts:11397` enforces `ifStatus` preconditions ONLY for
 * `resource === 'invoices'` today, so `update_draft_quote` stays gated until
 * `Frihet-ERP` implements `assertQuotePreconditions`.
 */
export const QUOTE_ATOMIC_CAS_ERP_GATE = Object.freeze({
  toolName: "update_draft_quote",
  targetPackageVersion: "1.0.6",
  ready: false,
  gated: true,
  enforcedResourcesInLiveErp: Object.freeze(["invoices"] as const),
  missingErpGuard: "assertQuotePreconditions",
  erpSourceEvidence: "The Frihet API invoice update endpoint, as deployed",
  preconditionParameter: "ifStatus",
  summary:
    "The Frihet API enforces ifStatus preconditions only for invoices; update_draft_quote stays gated until the API adds assertQuotePreconditions for quotes.",
} as const);
