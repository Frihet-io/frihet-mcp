/**
 * Formal error recovery & retryability contract (`Recovery Ladder`), inspired by
 * `morluto/rea`'s producer-owned recovery semantics.
 *
 * Classifies whether a failed tool call:
 * - definitively did not start (`not_started`),
 * - failed on a state precondition (`conflict_check_state`), or
 * - left downstream execution ambiguous (`unknown_check_recent`),
 *
 * and tells agent callers whether blind retries are safe (`retryable`) plus what
 * concrete correction (`updateMode`, `retryStrategy`) is required next.
 *
 * Pure module: zero `node:*` imports, zero network calls, Worker-compatible.
 */

export type RecoveryOutcomeStatus =
  | "not_started"
  | "conflict_check_state"
  | "unknown_check_recent";

export type RecoveryRetryStrategy =
  | "wait_and_retry_idempotent"
  | "read_state_before_retry"
  | "fix_input_and_retry"
  | "reconnect_credentials"
  | "upgrade_workspace_plan"
  | "do_not_retry";

export type RecoveryUpdateMode =
  | "none"
  | "parameter"
  | "auth"
  | "account_plan";

export interface ToolRecoveryClassification {
  readonly outcomeStatus: RecoveryOutcomeStatus;
  readonly retryable: boolean;
  readonly retryStrategy: RecoveryRetryStrategy;
  readonly updateMode: RecoveryUpdateMode;
}

export interface RecoveryClassificationInput {
  readonly statusCode?: number;
  readonly errorCode?: string;
  readonly isLocalValidation?: boolean;
  readonly operationOutcomeUnknown?: boolean;
}

/**
 * Derive conservative, fail-closed recovery semantics for an MCP tool error.
 * Blind retries are strictly limited to definitive 429 rate-limit refusals where
 * the server never accepted the mutation.
 */
export function classifyToolRecovery(
  input: RecoveryClassificationInput,
): ToolRecoveryClassification {
  const statusCode = input.statusCode;
  const code = typeof input.errorCode === "string" ? input.errorCode.trim().toUpperCase() : "";

  if (input.operationOutcomeUnknown) {
    return {
      outcomeStatus: "unknown_check_recent",
      retryable: false,
      retryStrategy: "read_state_before_retry",
      updateMode: "none",
    };
  }

  if (input.isLocalValidation) {
    return {
      outcomeStatus: "not_started",
      retryable: false,
      retryStrategy: "fix_input_and_retry",
      updateMode: "parameter",
    };
  }

  if (statusCode === 429) {
    return {
      outcomeStatus: "not_started",
      retryable: true,
      retryStrategy: "wait_and_retry_idempotent",
      updateMode: "none",
    };
  }

  if (statusCode === 401 || statusCode === 403) {
    if (statusCode === 403 && code === "PLAN_UPGRADE_REQUIRED") {
      return {
        outcomeStatus: "not_started",
        retryable: false,
        retryStrategy: "upgrade_workspace_plan",
        updateMode: "account_plan",
      };
    }
    return {
      outcomeStatus: "not_started",
      retryable: false,
      retryStrategy: "reconnect_credentials",
      updateMode: "auth",
    };
  }

  if (statusCode === 409) {
    if (code === "IDEMPOTENCY_REQUEST_IN_PROGRESS") {
      return {
        outcomeStatus: "unknown_check_recent",
        retryable: false,
        retryStrategy: "read_state_before_retry",
        updateMode: "none",
      };
    }
    if (code === "CLIENT_NAME_AMBIGUOUS") {
      return {
        outcomeStatus: "not_started",
        retryable: false,
        retryStrategy: "fix_input_and_retry",
        updateMode: "parameter",
      };
    }
    return {
      outcomeStatus: "conflict_check_state",
      retryable: false,
      retryStrategy: "read_state_before_retry",
      updateMode: "parameter",
    };
  }

  // 501: the server does not implement the operation. Nothing started, and the same
  // request will get the same answer, so no retry and no input change can help.
  if (statusCode === 501) {
    return {
      outcomeStatus: "not_started",
      retryable: false,
      retryStrategy: "do_not_retry",
      updateMode: "none",
    };
  }

  if (statusCode === 400 || statusCode === 404 || statusCode === 413 || statusCode === 422) {
    return {
      outcomeStatus: "not_started",
      retryable: false,
      retryStrategy: "fix_input_and_retry",
      updateMode: "parameter",
    };
  }

  return {
    outcomeStatus: "unknown_check_recent",
    retryable: false,
    retryStrategy: "read_state_before_retry",
    updateMode: "none",
  };
}
