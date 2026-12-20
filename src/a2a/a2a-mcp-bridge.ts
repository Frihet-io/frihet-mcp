/**
 * Dormant A2A 1.0 <-> MCP & Agent Work Bridge (the backend repository alignment).
 *
 * Pure, runtime-portable containment, validation, SSRF defense, role/scope
 * enforcement, and deterministic task-to-MCP translation layer.
 *
 * Security invariants:
 * - Fail-closed dormant containment (`A2A_PUBLIC_LIVE = false`): runtime
 *   dispatch throws `A2ADormantContainmentError` unless explicitly instantiated
 *   in sandbox mode, and the Agent Card publishes `supportedInterfaces: []`
 *   unless sandbox preview is explicitly enabled with a validated HTTPS URL.
 * - Zero network I/O, timers, dynamic code evaluation, or Node-only built-ins.
 * - Strict payload, part, and task-context UTF-8 byte limits.
 * - `viewer` role is stripped of write/assist capabilities (`INSUFFICIENT_ROLE_SCOPE`).
 * - Mutating MCP tools remain blocked (`input-required`, `mcpWritesBlocked: true`)
 *   until explicit human confirmation (`confirmed === true`) and required identifiers.
 */

export const A2A_PROTOCOL_VERSION = "1.0" as const;
export const A2A_PUBLIC_LIVE = false as const;
export const A2A_AGENT_CARD_PATH = "/.well-known/agent-card.json" as const;

export const A2A_LIMITS = Object.freeze({
  maxRequestPayloadBytes: 65536,
  maxMessagePartBytes: 32768,
  maxTaskContextBytes: 131072,
} as const);

export const A2A_CANONICAL_SKILLS = Object.freeze([
  "prepare_financial_summary",
  "create_invoice_draft",
  "reconcile_bank_transactions_assisted",
] as const);

export type A2ACanonicalSkillId = (typeof A2A_CANONICAL_SKILLS)[number];

export const A2A_CANONICAL_SCOPES = Object.freeze([
  "financial_summary:read",
  "invoices:draft",
  "bank_reconciliation:assist",
] as const);

export type A2AScope = (typeof A2A_CANONICAL_SCOPES)[number];

export type A2AMembershipRole =
  | "owner"
  | "admin"
  | "accountant"
  | "editor"
  | "viewer";

export const A2A_WRITE_CAPABLE_ROLES: readonly A2AMembershipRole[] = Object.freeze([
  "owner",
  "admin",
  "accountant",
  "editor",
]);

export type A2ABridgeValidationErrorCode =
  | "INSUFFICIENT_ROLE_SCOPE"
  | "PAYLOAD_TOO_LARGE"
  | "SSRF_BLOCKED"
  | "INVALID_SKILL"
  | "INVALID_AGENT_WORK_TRACE";

export class A2ADormantContainmentError extends Error {
  readonly code = "A2A_DORMANT_CONTAINMENT" as const;
  readonly httpStatus = 503 as const;

  constructor(
    message = "A2A bridge execution is blocked: Frihet A2A is in dormant non-deployed containment (A2A_PUBLIC_LIVE=false).",
  ) {
    super(`[frihet-a2a-dormant] ${message}`);
    this.name = "A2ADormantContainmentError";
  }
}

export class A2ABridgeValidationError extends Error {
  readonly code: A2ABridgeValidationErrorCode;
  readonly httpStatus: number;

  constructor(
    code: A2ABridgeValidationErrorCode,
    message: string,
    httpStatus?: number,
  ) {
    super(`[frihet-a2a:${code}] ${message}`);
    this.name = "A2ABridgeValidationError";
    this.code = code;
    this.httpStatus =
      httpStatus ??
      (code === "INSUFFICIENT_ROLE_SCOPE"
        ? 403
        : code === "PAYLOAD_TOO_LARGE"
          ? 413
          : 400);
  }
}

export interface A2ASkillDescriptor {
  readonly id: A2ACanonicalSkillId;
  readonly name: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly inputModes: readonly ["application/json"];
  readonly outputModes: readonly ["application/json"];
  readonly requiredScopes: readonly A2AScope[];
  readonly readOnly: boolean;
}

export interface A2ASupportedInterface {
  readonly url: string;
  readonly protocolBinding: "JSONRPC";
  readonly protocolVersion: typeof A2A_PROTOCOL_VERSION;
}

export interface DormantAgentCardOptions {
  readonly allowSandboxPreview?: boolean;
  readonly sandboxUrl?: string;
}

export interface DormantAgentCard {
  readonly protocolVersion: typeof A2A_PROTOCOL_VERSION;
  readonly name: "Frihet";
  readonly description: string;
  readonly cardPath: typeof A2A_AGENT_CARD_PATH;
  readonly dormant: true;
  readonly publicLive: typeof A2A_PUBLIC_LIVE;
  readonly provider: {
    readonly organization: "Frihet";
    readonly url: "https://frihet.io";
  };
  readonly documentationUrl: "https://docs.frihet.io";
  readonly capabilities: {
    readonly streaming: false;
    readonly pushNotifications: false;
    readonly stateTransitionHistory: true;
  };
  readonly defaultInputModes: readonly ["application/json"];
  readonly defaultOutputModes: readonly ["application/json"];
  readonly supportedInterfaces: readonly A2ASupportedInterface[];
  readonly skills: readonly A2ASkillDescriptor[];
  readonly limits: typeof A2A_LIMITS;
}

export interface A2ACallbackUrlValidationResult {
  readonly valid: boolean;
  readonly normalizedUrl?: string;
  readonly reason?: string;
}

export interface AgentWorkTrace {
  readonly agentWorkObjectiveId: string;
  readonly workspaceId: string;
  readonly principalId: string;
  readonly idempotencyKey: string;
}

export interface A2AMessagePart {
  readonly type?: string;
  readonly text?: string;
  readonly data?: Record<string, unknown>;
  readonly mediaType?: string;
}

export interface A2ABridgeDispatchInput {
  readonly skillId: string;
  readonly role: A2AMembershipRole;
  readonly scopes?: readonly string[];
  readonly input?: Record<string, unknown>;
  readonly parts?: readonly A2AMessagePart[];
  readonly taskContext?: Record<string, unknown> | string;
  readonly callbackUrl?: string;
  readonly agentWorkTrace: AgentWorkTrace;
  readonly taskId?: string;
  readonly contextId?: string;
}

export interface A2AMcpCallPlan {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly readOnly: boolean;
}

export type A2ATaskState = "completed" | "input-required";

export interface A2AMcpEnvelope {
  readonly protocolVersion: typeof A2A_PROTOCOL_VERSION;
  readonly workspaceId: string;
  readonly principalId: string;
  readonly agentWorkObjectiveId: string;
  readonly idempotencyKey: string;
  readonly role: A2AMembershipRole;
  readonly grantedScopes: readonly A2AScope[];
  readonly mcpWritesBlocked: boolean;
  readonly toolSequence: readonly string[];
  readonly calls: readonly A2AMcpCallPlan[];
  readonly agentWorkTrace: AgentWorkTrace;
}

export interface A2ABridgeDispatchResult {
  readonly protocolVersion: typeof A2A_PROTOCOL_VERSION;
  readonly taskId: string;
  readonly contextId: string;
  readonly skillId: A2ACanonicalSkillId;
  readonly state: A2ATaskState;
  readonly mcpWritesBlocked: boolean;
  readonly grantedScopes: readonly A2AScope[];
  readonly missingInputs?: readonly string[];
  readonly callbackUrl?: string;
  readonly agentWorkTrace: AgentWorkTrace;
  readonly mcpEnvelope: A2AMcpEnvelope;
  readonly mcpCalls: readonly A2AMcpCallPlan[];
  readonly mcpToolSequence: readonly string[];
}

export interface A2AMcpBridgeOptions {
  readonly sandboxMode?: boolean;
}

const CANONICAL_SKILL_DESCRIPTORS: Readonly<Record<A2ACanonicalSkillId, A2ASkillDescriptor>> =
  Object.freeze({
    prepare_financial_summary: Object.freeze({
      id: "prepare_financial_summary",
      name: "Prepare Financial Summary",
      description:
        "Read-only financial snapshot aggregating business context, monthly summary, and daily review.",
      tags: Object.freeze(["finance", "summary", "read-only"]),
      inputModes: Object.freeze(["application/json"]) as readonly ["application/json"],
      outputModes: Object.freeze(["application/json"]) as readonly ["application/json"],
      requiredScopes: Object.freeze(["financial_summary:read"]) as readonly A2AScope[],
      readOnly: true,
    }),
    create_invoice_draft: Object.freeze({
      id: "create_invoice_draft",
      name: "Create Invoice Draft",
      description:
        "Create a single provisional invoice draft for an existing client after explicit confirmation.",
      tags: Object.freeze(["invoicing", "draft", "write"]),
      inputModes: Object.freeze(["application/json"]) as readonly ["application/json"],
      outputModes: Object.freeze(["application/json"]) as readonly ["application/json"],
      requiredScopes: Object.freeze(["invoices:draft"]) as readonly A2AScope[],
      readOnly: false,
    }),
    reconcile_bank_transactions_assisted: Object.freeze({
      id: "reconcile_bank_transactions_assisted",
      name: "Reconcile Bank Transactions (Assisted)",
      description:
        "Generate a read-only reconciliation proposal and commit an explicit match only when confirmed.",
      tags: Object.freeze(["banking", "reconciliation", "assisted"]),
      inputModes: Object.freeze(["application/json"]) as readonly ["application/json"],
      outputModes: Object.freeze(["application/json"]) as readonly ["application/json"],
      requiredScopes: Object.freeze(["bank_reconciliation:assist"]) as readonly A2AScope[],
      readOnly: false,
    }),
  });

const TEXT_ENCODER = new TextEncoder();
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;

function utf8ByteLength(value: string): number {
  return TEXT_ENCODER.encode(value).byteLength;
}

function serializeBoundedJson(value: unknown, label: string): string {
  try {
    const serialized = JSON.stringify(value);
    return serialized ?? "null";
  } catch {
    throw new A2ABridgeValidationError(
      "PAYLOAD_TOO_LARGE",
      `${label} could not be serialized safely`,
    );
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCanonicalSkill(skillId: string): skillId is A2ACanonicalSkillId {
  return (A2A_CANONICAL_SKILLS as readonly string[]).includes(skillId);
}

function isValidRole(role: unknown): role is A2AMembershipRole {
  return (
    role === "owner" ||
    role === "admin" ||
    role === "accountant" ||
    role === "editor" ||
    role === "viewer"
  );
}

function isCanonicalScope(scope: string): scope is A2AScope {
  return (A2A_CANONICAL_SCOPES as readonly string[]).includes(scope);
}

function extractRawAuthorityHost(rawUrl: string): string | null {
  const afterScheme = rawUrl.replace(/^https:\/\//iu, "");
  const authorityEnd = afterScheme.search(/[/?#]/u);
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (!authority) return null;
  const atIndex = authority.lastIndexOf("@");
  const hostPort = atIndex === -1 ? authority : authority.slice(atIndex + 1);
  if (hostPort.startsWith("[")) {
    const closeBracket = hostPort.indexOf("]");
    return closeBracket === -1 ? hostPort : hostPort.slice(0, closeBracket + 1);
  }
  const colonIndex = hostPort.indexOf(":");
  return colonIndex === -1 ? hostPort : hostPort.slice(0, colonIndex);
}

function parseIpv4Part(part: string): number | null {
  if (/^0x[0-9a-f]+$/iu.test(part)) {
    const value = Number.parseInt(part, 16);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (/^0[0-7]+$/u.test(part)) {
    const value = Number.parseInt(part, 8);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (/^(?:0|[1-9][0-9]*)$/u.test(part)) {
    const value = Number.parseInt(part, 10);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  return null;
}

function parseIpv4Octets(host: string): readonly [number, number, number, number] | null {
  const cleaned = host.toLowerCase().replace(/\.+$/u, "");
  if (cleaned.length === 0) return null;
  const rawParts = cleaned.split(".");
  if (rawParts.length < 1 || rawParts.length > 4) return null;

  const nums: number[] = [];
  for (const part of rawParts) {
    const parsed = parseIpv4Part(part);
    if (parsed === null) return null;
    nums.push(parsed);
  }

  if (nums.length === 1) {
    const v = nums[0]!;
    if (v > 0xffffffff) return null;
    return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  }
  if (nums.length === 2) {
    const [a, b] = nums as [number, number];
    if (a > 0xff || b > 0xffffff) return null;
    return [a, (b >>> 16) & 0xff, (b >>> 8) & 0xff, b & 0xff];
  }
  if (nums.length === 3) {
    const [a, b, c] = nums as [number, number, number];
    if (a > 0xff || b > 0xff || c > 0xffff) return null;
    return [a, b, (c >>> 8) & 0xff, c & 0xff];
  }

  const [a, b, c, d] = nums as [number, number, number, number];
  if (a > 0xff || b > 0xff || c > 0xff || d > 0xff) return null;
  return [a, b, c, d];
}

function blockedIpv4Reason(octets: readonly [number, number, number, number]): string | null {
  const [b0, b1] = octets;
  if (b0 === 0) return "IPv4 unspecified range (0.0.0.0/8) is blocked";
  if (b0 === 10) return "IPv4 private range (10.0.0.0/8) is blocked";
  if (b0 === 100 && b1 >= 64 && b1 <= 127) {
    return "IPv4 CGNAT range (100.64.0.0/10) is blocked";
  }
  if (b0 === 127) return "IPv4 loopback range (127.0.0.0/8) is blocked";
  if (b0 === 169 && b1 === 254) {
    return "IPv4 link-local / metadata range (169.254.0.0/16) is blocked";
  }
  if (b0 === 172 && b1 >= 16 && b1 <= 31) {
    return "IPv4 private range (172.16.0.0/12) is blocked";
  }
  if (b0 === 192 && b1 === 168) {
    return "IPv4 private range (192.168.0.0/16) is blocked";
  }
  if (b0 >= 224) {
    return "IPv4 multicast or reserved range (224.0.0.0/3) is blocked";
  }
  return null;
}

function parseIpv6Groups(rawHost: string): readonly number[] | null {
  const bare = rawHost.startsWith("[") && rawHost.endsWith("]")
    ? rawHost.slice(1, -1)
    : rawHost;
  if (!bare.includes(":")) return null;
  if (bare.includes("%")) return null;

  const doubleColonIndex = bare.indexOf("::");
  if (doubleColonIndex !== -1 && bare.indexOf("::", doubleColonIndex + 2) !== -1) {
    return null;
  }

  const parseSegmentList = (segment: string): number[] | null => {
    if (segment === "") return [];
    const tokens = segment.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const ipv4 = parseIpv4Octets(token);
        if (!ipv4) return null;
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/iu.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  if (doubleColonIndex === -1) {
    const groups = parseSegmentList(bare);
    return groups && groups.length === 8 ? groups : null;
  }

  const leftText = bare.slice(0, doubleColonIndex);
  const rightText = bare.slice(doubleColonIndex + 2);
  const left = parseSegmentList(leftText);
  const right = parseSegmentList(rightText);
  if (!left || !right) return null;
  const zeroCount = 8 - (left.length + right.length);
  if (zeroCount < 1) return null;
  return [...left, ...Array<number>(zeroCount).fill(0), ...right];
}

function blockedIpv6Reason(groups: readonly number[]): string | null {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const allZeroPrefix6 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  if (allZeroPrefix6 && g6 === 0 && g7 === 0) {
    return "IPv6 unspecified address (::) is blocked";
  }
  if (allZeroPrefix6 && g6 === 0 && g7 === 1) {
    return "IPv6 loopback address (::1) is blocked";
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return "IPv6 IPv4-mapped range (::ffff:0:0/96) is blocked";
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return "IPv6 SIIT IPv4-translated range (::ffff:0:0:0/96) is blocked";
  }
  if (allZeroPrefix6) {
    return "IPv6 IPv4-compatible range (::/96) is blocked";
  }
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
    return "IPv6 discard-only range (100::/64) is blocked";
  }
  if (g0 === 0x2001 && g1 === 0x0000) {
    return "IPv6 Teredo tunnel range (2001::/32) is blocked";
  }
  if (g0 === 0x2002) {
    return "IPv6 6to4 tunnel range (2002::/16) is blocked";
  }
  if ((g0 & 0xfe00) === 0xfc00) {
    return "IPv6 unique-local range (fc00::/7) is blocked";
  }
  if ((g0 & 0xffc0) === 0xfe80) {
    return "IPv6 link-local range (fe80::/10) is blocked";
  }
  if ((g0 & 0xffc0) === 0xfec0) {
    return "IPv6 deprecated site-local range (fec0::/10) is blocked";
  }
  if ((g0 & 0xff00) === 0xff00) {
    return "IPv6 multicast range (ff00::/8) is blocked";
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
    return "IPv6 local-use NAT64 range (64:ff9b:1::/48) is blocked";
  }
  if (g0 === 0x0064 && g1 === 0xff9b) {
    const embeddedIpv4: readonly [number, number, number, number] = [
      (g6 >>> 8) & 0xff,
      g6 & 0xff,
      (g7 >>> 8) & 0xff,
      g7 & 0xff,
    ];
    const embeddedReason = blockedIpv4Reason(embeddedIpv4);
    if (embeddedReason) {
      return `IPv6 NAT64 embedded ${embeddedReason}`;
    }
  }
  return null;
}

function rejectUrl(
  reason: string,
  throwOnError: boolean,
): A2ACallbackUrlValidationResult {
  if (throwOnError) {
    throw new A2ABridgeValidationError("SSRF_BLOCKED", reason);
  }
  return { valid: false, reason };
}

/**
 * Validate an A2A callback or sandbox endpoint URL against SSRF vectors.
 */
export function validateA2ACallbackUrl(
  rawUrl: string,
  options?: { readonly throwOnError?: boolean },
): A2ACallbackUrlValidationResult {
  const throwOnError = options?.throwOnError === true;

  if (
    typeof rawUrl !== "string" ||
    rawUrl.trim().length === 0 ||
    rawUrl !== rawUrl.trim() ||
    CONTROL_CHAR_RE.test(rawUrl)
  ) {
    return rejectUrl("Callback URL must be a clean non-empty string", throwOnError);
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rejectUrl("Callback URL is not a valid URL", throwOnError);
  }

  if (parsed.protocol !== "https:") {
    return rejectUrl("Callback URL must use https:", throwOnError);
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return rejectUrl("Callback URL must not contain embedded credentials", throwOnError);
  }

  const normalizedHost = parsed.hostname.toLowerCase().replace(/\.+$/u, "");
  const rawAuthorityHost = (extractRawAuthorityHost(rawUrl) ?? "")
    .toLowerCase()
    .replace(/\.+$/u, "");

  if (normalizedHost.length === 0 || rawAuthorityHost.length === 0) {
    return rejectUrl("Callback URL must contain a non-empty hostname", throwOnError);
  }

  if (normalizedHost.includes("%") || rawAuthorityHost.includes("%")) {
    return rejectUrl("Callback URL hostname must not contain zone IDs or percent escapes", throwOnError);
  }

  if (
    normalizedHost === "localhost" ||
    normalizedHost.endsWith(".localhost") ||
    normalizedHost === "local" ||
    normalizedHost.endsWith(".local") ||
    normalizedHost === "internal" ||
    normalizedHost.endsWith(".internal")
  ) {
    return rejectUrl(
      `Callback hostname '${normalizedHost}' is blocked (.localhost/.local/.internal)`,
      throwOnError,
    );
  }

  if (normalizedHost.includes(":") || normalizedHost.startsWith("[")) {
    const ipv6Groups = parseIpv6Groups(normalizedHost);
    if (!ipv6Groups) {
      return rejectUrl("Malformed IPv6 host in callback URL", throwOnError);
    }
    const v6Reason = blockedIpv6Reason(ipv6Groups);
    if (v6Reason) {
      return rejectUrl(v6Reason, throwOnError);
    }
    return { valid: true, normalizedUrl: parsed.toString() };
  }

  const parsedIpv4 = parseIpv4Octets(normalizedHost);
  const rawIpv4 = parseIpv4Octets(rawAuthorityHost);
  if (parsedIpv4) {
    const v4Reason = blockedIpv4Reason(parsedIpv4);
    if (v4Reason) {
      return rejectUrl(v4Reason, throwOnError);
    }
    if (rawIpv4 && rawAuthorityHost !== parsedIpv4.join(".")) {
      return rejectUrl(
        "Non-canonical numeric IPv4 encoding (hex/octal/integer) is blocked",
        throwOnError,
      );
    }
  } else if (rawIpv4) {
    const v4Reason = blockedIpv4Reason(rawIpv4);
    if (v4Reason) {
      return rejectUrl(v4Reason, throwOnError);
    }
    return rejectUrl(
      "Non-canonical numeric IPv4 encoding (hex/octal/integer) is blocked",
      throwOnError,
    );
  }

  if (!normalizedHost.includes(".")) {
    return rejectUrl(
      `Single-label hostname '${normalizedHost}' is blocked`,
      throwOnError,
    );
  }

  return {
    valid: true,
    normalizedUrl: parsed.toString(),
  };
}

/**
 * Assert that a callback URL passes SSRF validation and return its normalized string.
 */
export function assertValidA2ACallbackUrl(rawUrl: string): string {
  const result = validateA2ACallbackUrl(rawUrl, { throwOnError: true });
  return result.normalizedUrl!;
}

/**
 * Build the canonical dormant A2A 1.0 Agent Card metadata.
 * `supportedInterfaces` stays empty while `A2A_PUBLIC_LIVE === false` unless
 * `allowSandboxPreview === true` AND `sandboxUrl` passes SSRF validation.
 */
export function buildDormantAgentCard(
  options?: DormantAgentCardOptions,
): DormantAgentCard {
  const supportedInterfaces: A2ASupportedInterface[] = [];

  if (!A2A_PUBLIC_LIVE && options?.allowSandboxPreview === true && options.sandboxUrl) {
    const validation = validateA2ACallbackUrl(options.sandboxUrl);
    if (validation.valid && validation.normalizedUrl) {
      supportedInterfaces.push(
        Object.freeze({
          url: validation.normalizedUrl,
          protocolBinding: "JSONRPC" as const,
          protocolVersion: A2A_PROTOCOL_VERSION,
        }),
      );
    }
  }

  return Object.freeze({
    protocolVersion: A2A_PROTOCOL_VERSION,
    name: "Frihet" as const,
    description:
      "AI-native business management and ERP agent for Spanish autonomous workers and SMBs.",
    cardPath: A2A_AGENT_CARD_PATH,
    dormant: true as const,
    publicLive: A2A_PUBLIC_LIVE,
    provider: Object.freeze({
      organization: "Frihet" as const,
      url: "https://frihet.io" as const,
    }),
    documentationUrl: "https://docs.frihet.io" as const,
    capabilities: Object.freeze({
      streaming: false as const,
      pushNotifications: false as const,
      stateTransitionHistory: true as const,
    }),
    defaultInputModes: Object.freeze(["application/json"]) as readonly ["application/json"],
    defaultOutputModes: Object.freeze(["application/json"]) as readonly ["application/json"],
    supportedInterfaces: Object.freeze(supportedInterfaces),
    skills: Object.freeze(
      A2A_CANONICAL_SKILLS.map((skillId) => CANONICAL_SKILL_DESCRIPTORS[skillId]),
    ),
    limits: A2A_LIMITS,
  });
}

/**
 * Resolve granted A2A scopes for a workspace role and optional key permissions.
 * Enforces the #4555 `viewer` restriction by stripping write/assist scopes.
 */
export function resolveA2AGrantedScopes(
  role: A2AMembershipRole,
  keyPermissions?: readonly string[],
): readonly A2AScope[] {
  if (!isValidRole(role)) {
    throw new A2ABridgeValidationError(
      "INSUFFICIENT_ROLE_SCOPE",
      `Unsupported workspace role '${String(role)}'`,
      403,
    );
  }

  let scopes: A2AScope[];
  if (keyPermissions !== undefined) {
    const deduped = new Set<A2AScope>();
    for (const raw of keyPermissions) {
      if (typeof raw === "string" && isCanonicalScope(raw.trim())) {
        deduped.add(raw.trim() as A2AScope);
      }
    }
    scopes = [...deduped];
  } else {
    scopes = [...A2A_CANONICAL_SCOPES];
  }

  if (!A2A_WRITE_CAPABLE_ROLES.includes(role)) {
    scopes = scopes.filter(
      (scope) =>
        scope !== "invoices:draft" && scope !== "bank_reconciliation:assist",
    );
  }

  return Object.freeze(scopes);
}

function validateAgentWorkTrace(rawTrace: unknown): AgentWorkTrace {
  if (!isPlainRecord(rawTrace)) {
    throw new A2ABridgeValidationError(
      "INVALID_AGENT_WORK_TRACE",
      "agentWorkTrace must be an object",
    );
  }

  const requiredFields = [
    "agentWorkObjectiveId",
    "workspaceId",
    "principalId",
    "idempotencyKey",
  ] as const;

  const normalized: Record<(typeof requiredFields)[number], string> = {
    agentWorkObjectiveId: "",
    workspaceId: "",
    principalId: "",
    idempotencyKey: "",
  };

  for (const field of requiredFields) {
    const raw = rawTrace[field];
    if (typeof raw !== "string") {
      throw new A2ABridgeValidationError(
        "INVALID_AGENT_WORK_TRACE",
        `agentWorkTrace.${field} must be a non-empty string`,
      );
    }
    const trimmed = raw.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > 200 ||
      CONTROL_CHAR_RE.test(trimmed) ||
      /\s/u.test(trimmed)
    ) {
      throw new A2ABridgeValidationError(
        "INVALID_AGENT_WORK_TRACE",
        `agentWorkTrace.${field} is empty, oversized, or contains unsafe whitespace/control characters`,
      );
    }
    normalized[field] = trimmed;
  }

  return Object.freeze(normalized);
}

function enforcePayloadBounds(request: A2ABridgeDispatchInput): void {
  if (Array.isArray(request.parts)) {
    for (let index = 0; index < request.parts.length; index += 1) {
      const partSerialized = serializeBoundedJson(
        request.parts[index],
        `parts[${index}]`,
      );
      const partBytes = utf8ByteLength(partSerialized);
      if (partBytes > A2A_LIMITS.maxMessagePartBytes) {
        throw new A2ABridgeValidationError(
          "PAYLOAD_TOO_LARGE",
          `Message part at index ${index} (${partBytes} bytes) exceeds ${A2A_LIMITS.maxMessagePartBytes} byte limit`,
        );
      }
    }
  }

  const { taskContext, ...requestWithoutContext } = request;
  const requestSerialized = serializeBoundedJson(
    requestWithoutContext,
    "request payload",
  );
  const requestBytes = utf8ByteLength(requestSerialized);
  if (requestBytes > A2A_LIMITS.maxRequestPayloadBytes) {
    throw new A2ABridgeValidationError(
      "PAYLOAD_TOO_LARGE",
      `Serialized request payload (${requestBytes} bytes) exceeds ${A2A_LIMITS.maxRequestPayloadBytes} byte limit`,
    );
  }

  if (taskContext !== undefined) {
    const contextSerialized =
      typeof taskContext === "string"
        ? taskContext
        : serializeBoundedJson(taskContext, "taskContext");
    const contextBytes = utf8ByteLength(contextSerialized);
    if (contextBytes > A2A_LIMITS.maxTaskContextBytes) {
      throw new A2ABridgeValidationError(
        "PAYLOAD_TOO_LARGE",
        `Task context (${contextBytes} bytes) exceeds ${A2A_LIMITS.maxTaskContextBytes} byte limit`,
      );
    }
  }
}

function extractEffectiveInput(request: A2ABridgeDispatchInput): Record<string, unknown> {
  if (isPlainRecord(request.input)) {
    return request.input;
  }
  if (Array.isArray(request.parts)) {
    for (const part of request.parts) {
      if (isPlainRecord(part) && isPlainRecord(part.data)) {
        return part.data;
      }
    }
  }
  return {};
}

function nonEmptyTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Dormant-contained A2A 1.0 <-> MCP & Agent Work translation bridge.
 */
export class A2AMcpBridge {
  private readonly sandboxMode: boolean;

  constructor(options?: A2AMcpBridgeOptions) {
    this.sandboxMode = options?.sandboxMode === true;
  }

  getAgentCard(options?: DormantAgentCardOptions): DormantAgentCard {
    return buildDormantAgentCard(options);
  }

  dispatchTask(request: A2ABridgeDispatchInput): A2ABridgeDispatchResult {
    if (!this.sandboxMode) {
      throw new A2ADormantContainmentError(
        "dispatchTask blocked: sandboxMode must be explicitly enabled while A2A_PUBLIC_LIVE is false.",
      );
    }

    if (!isPlainRecord(request)) {
      throw new A2ABridgeValidationError(
        "INVALID_AGENT_WORK_TRACE",
        "Request must be an object",
      );
    }

    enforcePayloadBounds(request);

    let normalizedCallbackUrl: string | undefined;
    if (request.callbackUrl !== undefined) {
      normalizedCallbackUrl = assertValidA2ACallbackUrl(request.callbackUrl);
    }

    const trace = validateAgentWorkTrace(request.agentWorkTrace);

    if (typeof request.skillId !== "string" || !isCanonicalSkill(request.skillId)) {
      throw new A2ABridgeValidationError(
        "INVALID_SKILL",
        `Skill '${String(request.skillId)}' is not registered in A2A_CANONICAL_SKILLS`,
      );
    }

    const skill = CANONICAL_SKILL_DESCRIPTORS[request.skillId];
    const grantedScopes = resolveA2AGrantedScopes(request.role, request.scopes);

    const missingScopes = skill.requiredScopes.filter(
      (reqScope) => !grantedScopes.includes(reqScope),
    );
    if (missingScopes.length > 0) {
      throw new A2ABridgeValidationError(
        "INSUFFICIENT_ROLE_SCOPE",
        `Role '${request.role}' lacks required scope(s) [${missingScopes.join(", ")}] for skill '${skill.id}'`,
        403,
      );
    }

    const inputPayload = extractEffectiveInput(request);
    const taskId =
      nonEmptyTrimmedString(request.taskId) ??
      `a2a_${trace.agentWorkObjectiveId}_${trace.idempotencyKey}`;
    const contextId =
      nonEmptyTrimmedString(request.contextId) ??
      `ctx_${trace.workspaceId}_${trace.agentWorkObjectiveId}`;

    let state: A2ATaskState;
    let mcpWritesBlocked: boolean;
    let mcpCalls: readonly A2AMcpCallPlan[];
    let missingInputs: string[] = [];

    if (skill.id === "prepare_financial_summary") {
      const month = nonEmptyTrimmedString(inputPayload.month);
      const locale = nonEmptyTrimmedString(inputPayload.locale);
      state = "completed";
      mcpWritesBlocked = true;
      mcpCalls = Object.freeze([
        Object.freeze({
          tool: "get_business_context",
          args: Object.freeze({ workspaceId: trace.workspaceId }),
          readOnly: true,
        }),
        Object.freeze({
          tool: "get_monthly_summary",
          args: Object.freeze(month ? { month } : {}),
          readOnly: true,
        }),
        Object.freeze({
          tool: "review_today",
          args: Object.freeze(locale ? { locale } : {}),
          readOnly: true,
        }),
      ]);
    } else if (skill.id === "create_invoice_draft") {
      const clientId = nonEmptyTrimmedString(inputPayload.clientId);
      const confirmed = inputPayload.confirmed === true;

      if (!confirmed || !clientId) {
        if (!clientId) missingInputs.push("clientId");
        if (!confirmed) missingInputs.push("confirmed");
        state = "input-required";
        mcpWritesBlocked = true;
        mcpCalls = Object.freeze([]);
      } else {
        const items = Array.isArray(inputPayload.items) ? inputPayload.items : [];
        state = "completed";
        mcpWritesBlocked = false;
        mcpCalls = Object.freeze([
          Object.freeze({
            tool: "create_invoice",
            args: Object.freeze({
              clientId,
              items,
              provisionalDraft: true,
              idempotencyKey: trace.idempotencyKey,
            }),
            readOnly: false,
          }),
        ]);
      }
    } else {
      // reconcile_bank_transactions_assisted
      const confirmed = inputPayload.confirmed === true;
      const transactionId = nonEmptyTrimmedString(inputPayload.transactionId);
      const documentId = nonEmptyTrimmedString(inputPayload.documentId);
      const accountId = nonEmptyTrimmedString(inputPayload.accountId);

      if (!confirmed || !transactionId || !documentId) {
        if (!confirmed) missingInputs.push("confirmed");
        if (!transactionId) missingInputs.push("transactionId");
        if (!documentId) missingInputs.push("documentId");
        state = "input-required";
        mcpWritesBlocked = true;
        mcpCalls = Object.freeze([
          Object.freeze({
            tool: "review_reconciliation",
            args: Object.freeze({
              ...(accountId ? { accountId } : {}),
              ...(transactionId ? { transactionId } : {}),
              mode: "proposal_only",
            }),
            readOnly: true,
          }),
        ]);
      } else {
        const documentType =
          inputPayload.documentType === "expense" ? "expense" : "invoice";
        state = "completed";
        mcpWritesBlocked = false;
        mcpCalls = Object.freeze([
          Object.freeze({
            tool: "match_transaction_to_invoice",
            args: Object.freeze({
              transactionId,
              documentId,
              documentType,
              confirm: true,
              idempotencyKey: trace.idempotencyKey,
            }),
            readOnly: false,
          }),
        ]);
      }
    }

    const mcpToolSequence = Object.freeze(mcpCalls.map((call) => call.tool));
    const mcpEnvelope: A2AMcpEnvelope = Object.freeze({
      protocolVersion: A2A_PROTOCOL_VERSION,
      workspaceId: trace.workspaceId,
      principalId: trace.principalId,
      agentWorkObjectiveId: trace.agentWorkObjectiveId,
      idempotencyKey: trace.idempotencyKey,
      role: request.role,
      grantedScopes,
      mcpWritesBlocked,
      toolSequence: mcpToolSequence,
      calls: mcpCalls,
      agentWorkTrace: trace,
    });

    return Object.freeze({
      protocolVersion: A2A_PROTOCOL_VERSION,
      taskId,
      contextId,
      skillId: skill.id,
      state,
      mcpWritesBlocked,
      grantedScopes,
      ...(missingInputs.length > 0 ? { missingInputs: Object.freeze(missingInputs) } : {}),
      ...(normalizedCallbackUrl ? { callbackUrl: normalizedCallbackUrl } : {}),
      agentWorkTrace: trace,
      mcpEnvelope,
      mcpCalls,
      mcpToolSequence,
    });
  }
}
