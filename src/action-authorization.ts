/**
 * Fail-closed action authorization contract for mutating MCP workflows.
 *
 * Ensures that neither a local `confirm=true` flag nor a bare UI iframe button
 * click can execute writes without:
 * 1. Fresh server state within a bounded window (`maxAgeMs`).
 * 2. Matching canonical state digest (`computeResourceStateDigest`) so mutations
 *    never proceed on drifted records (status, amounts, currency, recipient).
 * 3. Explicit binding between the authorized effect, resource, and recipient/target.
 * 4. Valid `idempotencyKey` and readback-first recovery on `409 IDEMPOTENCY_REQUEST_IN_PROGRESS`.
 * 5. Explicit cancellation aborting with zero backend writes.
 *
 * Runtime-portable across Node.js and Cloudflare Workers (Web Crypto only).
 */

export const ACTION_AUTHORIZATION_VERSION = 1 as const;
export const DEFAULT_AUTHORIZATION_MAX_AGE_MS = 300_000;
export const MAX_FUTURE_CLOCK_SKEW_MS = 5_000;
export const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9._:-]{8,128}$/u;

export interface ActionResourceSnapshot {
  readonly resourceType: string;
  readonly resourceId: string;
  readonly status?: string | null;
  readonly updatedAt?: string | null;
  readonly documentNumber?: string | null;
  readonly total?: number | null;
  readonly amount?: number | null;
  readonly currency?: string | null;
  readonly recipientOrTarget?: string | null;
  readonly extra?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface ActionEffectBinding {
  readonly toolName: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly intendedEffect: string;
  readonly recipientOrTarget: string | null;
}

export interface PresentedAuthorizationContext {
  readonly stateDigest: string;
  readonly fetchedAt: string;
  readonly binding: ActionEffectBinding;
}

export interface CurrentExecutionContext {
  readonly snapshot: ActionResourceSnapshot;
  readonly toolName: string;
  readonly intendedEffect: string;
  readonly recipientOrTarget: string | null;
}

export type ActionAuthorizationChannel =
  | "conversation"
  | "mcp_app_ui"
  | "elicitation"
  | "api";

export interface VerifyActionAuthorizationInput {
  readonly humanConfirmed: unknown;
  readonly sourceChannel: ActionAuthorizationChannel;
  readonly presented: PresentedAuthorizationContext;
  readonly current: CurrentExecutionContext;
  readonly cancelled?: boolean;
  readonly idempotencyKey?: string;
  readonly requiresIdempotencyKey?: boolean;
  readonly requiresExplicitRecipient?: boolean;
  readonly maxAgeMs?: number;
  readonly nowMs?: number;
}

export type ActionAuthorizationRejectionCode =
  | "ACTION_CANCELLED"
  | "CONFIRMATION_REQUIRED"
  | "INVALID_STATE_TIMESTAMP"
  | "STALE_AUTHORIZATION_WINDOW"
  | "RESOURCE_STATE_DRIFT"
  | "EFFECT_RECIPIENT_MISMATCH"
  | "MISSING_EXPLICIT_RECIPIENT"
  | "MISSING_OR_INVALID_IDEMPOTENCY_KEY";

export type ActionAuthorizationDecision =
  | {
      readonly ok: true;
      readonly stateDigest: string;
      readonly boundAtMs: number;
      readonly idempotencyKey?: string;
    }
  | {
      readonly ok: false;
      readonly code: ActionAuthorizationRejectionCode;
      readonly reason: string;
      readonly executeWritesAllowed: false;
    };

export interface IdempotencyConflictClassification {
  readonly isConflictInProgress: boolean;
  readonly retryWithNewKeyAllowed: boolean;
  readonly recoveryAction: "readback_required" | "none";
  readonly guidance: string;
}

const EFFECTS_REQUIRING_RECIPIENT = new Set([
  "send_email",
  "email_or_invitation",
  "fiscal_submit",
  "webhook_delivery",
  "portal_domain_verify",
]);

function normalizeFiniteOrNull(value: number | null | undefined, label: string): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isFinite(value)) {
    throw new Error(`Action authorization ${label} must be a finite number`);
  }
  return value;
}

function canonicalSnapshotRecord(snapshot: ActionResourceSnapshot): Record<string, unknown> {
  const extraEntries = snapshot.extra
    ? Object.entries(snapshot.extra)
        .filter(([, value]) => value !== undefined)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, value]) => {
          if (typeof value === "number" && !Number.isFinite(value)) {
            throw new Error(`Action authorization extra.${key} must be finite`);
          }
          return [key, value] as const;
        })
    : [];

  return {
    amount: normalizeFiniteOrNull(snapshot.amount, "amount"),
    currency: snapshot.currency ?? null,
    documentNumber: snapshot.documentNumber ?? null,
    extra: Object.fromEntries(extraEntries),
    recipientOrTarget: snapshot.recipientOrTarget ?? null,
    resourceId: snapshot.resourceId,
    resourceType: snapshot.resourceType,
    status: snapshot.status ?? null,
    total: normalizeFiniteOrNull(snapshot.total, "total"),
    updatedAt: snapshot.updatedAt ?? null,
  };
}

/**
 * Compute a deterministic SHA-256 hex digest over normalized resource state fields
 * so mutations can detect server-side drift since the state was last shown.
 */
export async function computeResourceStateDigest(
  snapshot: ActionResourceSnapshot,
): Promise<string> {
  if (!snapshot.resourceType.trim() || !snapshot.resourceId.trim()) {
    throw new Error("Action authorization snapshot requires non-empty resourceType and resourceId");
  }
  const canonical = JSON.stringify(canonicalSnapshotRecord(snapshot));
  const encoded = new TextEncoder().encode(canonical);
  const webCrypto = (globalThis as unknown as {
    crypto: { subtle: { digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer> } };
  }).crypto;
  const digestBuffer = await webCrypto.subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(digestBuffer))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function constantTimeHexEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

function reject(
  code: ActionAuthorizationRejectionCode,
  reason: string,
): ActionAuthorizationDecision {
  return { ok: false, code, reason, executeWritesAllowed: false };
}

/**
 * Verify that an action is explicitly confirmed, bound to fresh resource state
 * and its target/effect/recipient, and carries a safe idempotency key.
 * Rendering or UI events alone must never pass without a verified digest and confirmation.
 */
export async function verifyActionAuthorization(
  input: VerifyActionAuthorizationInput,
): Promise<ActionAuthorizationDecision> {
  if (input.cancelled === true) {
    return reject("ACTION_CANCELLED", "Action was cancelled before execution; zero writes allowed.");
  }

  if (input.humanConfirmed !== true) {
    return reject(
      "CONFIRMATION_REQUIRED",
      `Explicit human authorization is required (${input.sourceChannel}); UI focus or partial flags grant zero write authority.`,
    );
  }

  const maxAgeMs = input.maxAgeMs ?? DEFAULT_AUTHORIZATION_MAX_AGE_MS;
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
    throw new Error("Action authorization maxAgeMs must be a positive finite number");
  }
  const nowMs = input.nowMs ?? Date.now();
  const fetchedMs = Date.parse(input.presented.fetchedAt);
  if (!Number.isFinite(fetchedMs) || !Number.isFinite(nowMs)) {
    return reject("INVALID_STATE_TIMESTAMP", "Presented fetchedAt timestamp is missing or invalid.");
  }
  const ageMs = nowMs - fetchedMs;
  if (ageMs < -MAX_FUTURE_CLOCK_SKEW_MS) {
    return reject("INVALID_STATE_TIMESTAMP", "Presented fetchedAt timestamp is in the future.");
  }
  if (ageMs > maxAgeMs) {
    return reject(
      "STALE_AUTHORIZATION_WINDOW",
      `Authorized snapshot expired (${Math.round(ageMs / 1000)}s old > ${Math.round(maxAgeMs / 1000)}s window); reload fresh state before retrying.`,
    );
  }

  const { binding } = input.presented;
  const { current } = input;
  const normalizedEffect = current.intendedEffect.trim().toLowerCase();
  if (!normalizedEffect) {
    return reject("EFFECT_RECIPIENT_MISMATCH", "Authorized effect cannot be empty.");
  }
  const recipientRequired = input.requiresExplicitRecipient
    ?? EFFECTS_REQUIRING_RECIPIENT.has(normalizedEffect);
  if (recipientRequired && (!current.recipientOrTarget || !current.recipientOrTarget.trim())) {
    return reject(
      "MISSING_EXPLICIT_RECIPIENT",
      `Effect '${normalizedEffect}' requires an explicit recipient or target.`,
    );
  }

  if (
    current.snapshot.recipientOrTarget !== undefined &&
    current.snapshot.recipientOrTarget !== current.recipientOrTarget
  ) {
    return reject(
      "EFFECT_RECIPIENT_MISMATCH",
      "Execution recipient differs from the recipient recorded on the fresh resource snapshot.",
    );
  }

  if (
    binding.toolName !== current.toolName ||
    binding.resourceType !== current.snapshot.resourceType ||
    binding.resourceId !== current.snapshot.resourceId ||
    binding.intendedEffect.trim().toLowerCase() !== normalizedEffect ||
    binding.recipientOrTarget !== current.recipientOrTarget
  ) {
    return reject(
      "EFFECT_RECIPIENT_MISMATCH",
      "Authorized tool, resource, effect, or recipient no longer matches the presented action.",
    );
  }

  if (typeof input.presented.stateDigest !== "string" || !/^[0-9a-f]{64}$/iu.test(input.presented.stateDigest)) {
    return reject(
      "RESOURCE_STATE_DRIFT",
      "Presented state digest is missing or malformed; read current state again before acting.",
    );
  }
  const expectedDigest = await computeResourceStateDigest(current.snapshot);
  if (!constantTimeHexEqual(input.presented.stateDigest.toLowerCase(), expectedDigest)) {
    return reject(
      "RESOURCE_STATE_DRIFT",
      "Server resource state changed since authorization was shown; read current state again before acting.",
    );
  }

  if (input.requiresIdempotencyKey !== false) {
    if (typeof input.idempotencyKey !== "string" || !IDEMPOTENCY_KEY_REGEX.test(input.idempotencyKey)) {
      return reject(
        "MISSING_OR_INVALID_IDEMPOTENCY_KEY",
        "Non-idempotent or side-effecting mutation requires an explicit Idempotency-Key (8-128 safe characters).",
      );
    }
    return { ok: true, stateDigest: expectedDigest, boundAtMs: nowMs, idempotencyKey: input.idempotencyKey };
  }

  return { ok: true, stateDigest: expectedDigest, boundAtMs: nowMs };
}

/**
 * Classify 409 IDEMPOTENCY_REQUEST_IN_PROGRESS failures so callers NEVER mint a
 * fresh Idempotency-Key and instead read back the record state first.
 */
export function classifyIdempotencyConflict(
  error: unknown,
): IdempotencyConflictClassification {
  const errObj = typeof error === "object" && error !== null
    ? (error as { statusCode?: unknown; status?: unknown; code?: unknown; message?: unknown })
    : undefined;
  const statusCode = typeof errObj?.statusCode === "number"
    ? errObj.statusCode
    : typeof errObj?.status === "number"
      ? errObj.status
      : undefined;
  const code = typeof errObj?.code === "string" ? errObj.code : "";
  const message = error instanceof Error
    ? error.message
    : typeof errObj?.message === "string"
      ? errObj.message
      : String(error ?? "");

  const hasInProgressMarker =
    code === "IDEMPOTENCY_REQUEST_IN_PROGRESS" ||
    message.includes("IDEMPOTENCY_REQUEST_IN_PROGRESS");
  const isInProgress = hasInProgressMarker && (statusCode === undefined || statusCode === 409);

  if (!isInProgress) {
    return {
      isConflictInProgress: false,
      retryWithNewKeyAllowed: false,
      recoveryAction: "none",
      guidance: "Inspect error details before retrying.",
    };
  }

  return {
    isConflictInProgress: true,
    retryWithNewKeyAllowed: false,
    recoveryAction: "readback_required",
    guidance:
      "409 IDEMPOTENCY_REQUEST_IN_PROGRESS: Read back the current resource state before deciding; never retry with a new Idempotency-Key.",
  };
}

/**
 * Guard a mutating execution callback behind `verifyActionAuthorization`:
 * guarantees zero writes reach `execute` unless every precondition holds.
 */
export async function executeAuthorizedMutation<TResult>(
  input: VerifyActionAuthorizationInput,
  execute: (decision: Extract<ActionAuthorizationDecision, { readonly ok: true }>) => Promise<TResult>,
): Promise<
  | { readonly ok: true; readonly result: TResult; readonly authorization: Extract<ActionAuthorizationDecision, { readonly ok: true }> }
  | Extract<ActionAuthorizationDecision, { readonly ok: false }>
> {
  const decision = await verifyActionAuthorization(input);
  if (!decision.ok) return decision;
  const result = await execute(decision);
  return { ok: true, result, authorization: decision };
}
