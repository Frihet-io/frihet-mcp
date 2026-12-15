/**
 * Pipeline stage span recording and scoped context read caching for Frihet MCP.
 *
 * Design invariants:
 *   - Zero network sinks, timers, or dynamic execution (passes AST emitter gate).
 *   - Zero `node:*` imports so Node.js stdio and Cloudflare Workers behave identically.
 *   - Fail-open observability projection: strict allowlist with zero PII, user IDs,
 *     workspace IDs, credentials, or raw tool arguments/outputs.
 *   - Fail-closed multi-tenant cache isolation: every cache key binds both a
 *     non-empty `workspaceScopeKey` and a hashed `credentialFingerprint`.
 */

export const PIPELINE_STAGES = [
  "auth_session",
  "upstream_api",
  "domain_fiscal_transform",
  "policy_redaction",
  "mcp_wire_serialize",
] as const;

export type PipelineStage = (typeof PIPELINE_STAGES)[number];
export type SpanStatus = "ok" | "error";

const PIPELINE_STAGE_SET: ReadonlySet<string> = new Set(PIPELINE_STAGES);
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/u;
const SURFACE_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/u;
const TRACE_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/u;

const DEFAULT_MAX_SAMPLES = 500;
const DEFAULT_CACHE_MAX_ENTRIES = 128;
const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_FINGERPRINT_PREFIX_HEX = 16;
const INTERNAL_CREDENTIAL_HASH_PREFIX_HEX = 24;

// Standard FIPS 180-4 SHA-256 round constants.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const UTF8_ENCODER = new TextEncoder();

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/**
 * Pure synchronous FIPS 180-4 SHA-256 hex digest over UTF-8 input.
 * Avoids `node:crypto` imports so runtime code stays Worker-compatible.
 */
export function sha256Hex(input: string): string {
  const bytes = UTF8_ENCODER.encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  const hash = new Uint32Array(SHA256_INIT);
  const schedule = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      schedule[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(schedule[i - 15], 7) ^ rotr(schedule[i - 15], 18) ^ (schedule[i - 15] >>> 3);
      const s1 = rotr(schedule[i - 2], 17) ^ rotr(schedule[i - 2], 19) ^ (schedule[i - 2] >>> 10);
      schedule[i] = (schedule[i - 16] + s0 + schedule[i - 7] + s1) >>> 0;
    }

    let a = hash[0];
    let b = hash[1];
    let c = hash[2];
    let d = hash[3];
    let e = hash[4];
    let f = hash[5];
    let g = hash[6];
    let h = hash[7];

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + schedule[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + h) >>> 0;
  }

  let hex = "";
  for (let i = 0; i < hash.length; i += 1) {
    hex += hash[i].toString(16).padStart(8, "0");
  }
  return hex;
}

/**
 * Derive a non-reversible short SHA-256 hex prefix from a raw credential.
 * Never returns or retains the original secret.
 */
export function deriveCredentialFingerprint(
  rawCredential: string,
  prefixLength = DEFAULT_FINGERPRINT_PREFIX_HEX,
): string {
  if (typeof rawCredential !== "string" || rawCredential.trim().length === 0) {
    throw new Error("Credential must be a non-empty string to derive a fingerprint");
  }
  if (!Number.isInteger(prefixLength) || prefixLength < 8 || prefixLength > 64) {
    throw new RangeError("prefixLength must be an integer between 8 and 64");
  }
  return sha256Hex(rawCredential).slice(0, prefixLength);
}

function defaultMonotonicNowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

function defaultWallNowMs(): number {
  return Date.now();
}

function assertPipelineStage(stage: unknown): asserts stage is PipelineStage {
  if (typeof stage !== "string" || !PIPELINE_STAGE_SET.has(stage)) {
    throw new RangeError(`Invalid pipeline stage: ${String(stage)}`);
  }
}

function sanitizeToolName(value: unknown): string {
  return typeof value === "string" && TOOL_NAME_RE.test(value) ? value : "unknown_tool";
}

function sanitizeSurface(value: unknown): string {
  return typeof value === "string" && SURFACE_NAME_RE.test(value) ? value : "unknown";
}

function sanitizeTraceId(value: unknown): string | undefined {
  return typeof value === "string" && TRACE_ID_RE.test(value) ? value : undefined;
}

function computeNearestRankPercentile(sortedAsc: readonly number[], quantile: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil(quantile * sortedAsc.length) - 1),
  );
  return sortedAsc[idx];
}

export interface StageSpanContext {
  toolName?: string;
  coldStart?: boolean;
  surface?: string;
  traceId?: string;
}

export interface StageSpanRecord {
  stage: PipelineStage;
  toolName: string;
  coldStart: boolean;
  surface: string;
  status: SpanStatus;
  durationMs: number;
  traceId?: string;
}

export interface ActiveStageSpan {
  readonly stage: PipelineStage;
  end: (status?: SpanStatus) => StageSpanRecord;
}

export interface StageLatencyStats {
  count: number;
  errorCount: number;
  coldCount: number;
  warmCount: number;
  p50Ms: number;
  p95Ms: number;
  coldP95Ms: number | null;
  warmP95Ms: number | null;
  totalMs: number;
  maxMs: number;
}

export interface RecorderStageSummary {
  totalSamples: number;
  stages: Record<PipelineStage, StageLatencyStats>;
  dominantStage: PipelineStage | null;
}

export interface LangfuseStageAttributes {
  service: "frihet-mcp";
  traceId: string;
  coldStart: boolean;
  totalDurationMs: number;
  dominantStage: PipelineStage | null;
  stageDurationsMs: Partial<Record<PipelineStage, number>>;
  toolName?: string;
  surface?: string;
  hasError: boolean;
  sampleCount: number;
}

export interface ToolStageSpanRecorderOptions {
  maxSamples?: number;
  nowMs?: () => number;
}

/**
 * Bounded in-memory recorder for canonical MCP tool pipeline stage durations.
 */
export class ToolStageSpanRecorder {
  private readonly maxSamples: number;
  private readonly nowMs: () => number;
  private readonly buffer: Array<StageSpanRecord | undefined>;
  private writeCursor = 0;
  private bufferedCount = 0;

  constructor(options: ToolStageSpanRecorderOptions = {}) {
    const maxSamples = options.maxSamples ?? DEFAULT_MAX_SAMPLES;
    if (!Number.isInteger(maxSamples) || maxSamples < 1) {
      throw new RangeError("maxSamples must be a positive integer");
    }
    this.maxSamples = maxSamples;
    this.nowMs = options.nowMs ?? defaultMonotonicNowMs;
    this.buffer = new Array<StageSpanRecord | undefined>(maxSamples);
  }

  get sampleCount(): number {
    return this.bufferedCount;
  }

  startSpan(stage: PipelineStage, context: StageSpanContext = {}): ActiveStageSpan {
    assertPipelineStage(stage);
    const startMs = this.nowMs();
    const safeToolName = sanitizeToolName(context.toolName);
    const safeSurface = sanitizeSurface(context.surface);
    const coldStart = context.coldStart === true;
    const safeTraceId = sanitizeTraceId(context.traceId);

    let settled: StageSpanRecord | undefined;

    return {
      stage,
      end: (status: SpanStatus = "ok"): StageSpanRecord => {
        if (settled) {
          return settled;
        }
        const safeStatus: SpanStatus = status === "error" ? "error" : "ok";
        const endMs = this.nowMs();
        const delta = endMs - startMs;
        const durationMs = Number.isFinite(delta) && delta >= 0 ? delta : 0;

        settled = {
          stage,
          toolName: safeToolName,
          coldStart,
          surface: safeSurface,
          status: safeStatus,
          durationMs,
          ...(safeTraceId ? { traceId: safeTraceId } : {}),
        };
        this.pushSample(settled);
        return settled;
      },
    };
  }

  async measureStage<T>(
    stage: PipelineStage,
    context: StageSpanContext,
    fn: () => T | Promise<T>,
  ): Promise<T> {
    const span = this.startSpan(stage, context);
    try {
      const result = await fn();
      span.end("ok");
      return result;
    } catch (error) {
      span.end("error");
      throw error;
    }
  }

  getSamples(): StageSpanRecord[] {
    if (this.bufferedCount === 0) return [];
    const result: StageSpanRecord[] = [];
    const startIdx = this.bufferedCount < this.maxSamples ? 0 : this.writeCursor;
    for (let i = 0; i < this.bufferedCount; i += 1) {
      const idx = (startIdx + i) % this.maxSamples;
      const item = this.buffer[idx];
      if (item) result.push(item);
    }
    return result;
  }

  clear(): void {
    this.buffer.fill(undefined);
    this.writeCursor = 0;
    this.bufferedCount = 0;
  }

  getStageStats(): RecorderStageSummary {
    const samples = this.getSamples();
    const buckets: Record<PipelineStage, StageSpanRecord[]> = {
      auth_session: [],
      upstream_api: [],
      domain_fiscal_transform: [],
      policy_redaction: [],
      mcp_wire_serialize: [],
    };

    for (const sample of samples) {
      buckets[sample.stage].push(sample);
    }

    const stages = {} as Record<PipelineStage, StageLatencyStats>;
    let dominantStage: PipelineStage | null = null;
    let dominantTotalMs = -1;
    let dominantP95Ms = -1;

    for (const stage of PIPELINE_STAGES) {
      const entries = buckets[stage];
      if (entries.length === 0) {
        stages[stage] = {
          count: 0,
          errorCount: 0,
          coldCount: 0,
          warmCount: 0,
          p50Ms: 0,
          p95Ms: 0,
          coldP95Ms: null,
          warmP95Ms: null,
          totalMs: 0,
          maxMs: 0,
        };
        continue;
      }

      const allDurations: number[] = [];
      const coldDurations: number[] = [];
      const warmDurations: number[] = [];
      let errorCount = 0;
      let totalMs = 0;
      let maxMs = 0;

      for (const entry of entries) {
        allDurations.push(entry.durationMs);
        totalMs += entry.durationMs;
        if (entry.durationMs > maxMs) maxMs = entry.durationMs;
        if (entry.status === "error") errorCount += 1;
        if (entry.coldStart) coldDurations.push(entry.durationMs);
        else warmDurations.push(entry.durationMs);
      }

      allDurations.sort((a, b) => a - b);
      coldDurations.sort((a, b) => a - b);
      warmDurations.sort((a, b) => a - b);

      const p50Ms = computeNearestRankPercentile(allDurations, 0.5);
      const p95Ms = computeNearestRankPercentile(allDurations, 0.95);
      const coldP95Ms = coldDurations.length > 0
        ? computeNearestRankPercentile(coldDurations, 0.95)
        : null;
      const warmP95Ms = warmDurations.length > 0
        ? computeNearestRankPercentile(warmDurations, 0.95)
        : null;

      stages[stage] = {
        count: entries.length,
        errorCount,
        coldCount: coldDurations.length,
        warmCount: warmDurations.length,
        p50Ms,
        p95Ms,
        coldP95Ms,
        warmP95Ms,
        totalMs,
        maxMs,
      };

      if (
        totalMs > dominantTotalMs
        || (totalMs === dominantTotalMs && p95Ms > dominantP95Ms)
      ) {
        dominantStage = stage;
        dominantTotalMs = totalMs;
        dominantP95Ms = p95Ms;
      }
    }

    return {
      totalSamples: samples.length,
      stages,
      dominantStage,
    };
  }

  /**
   * Project strictly bounded, non-PII attributes compatible with `src/observability.ts`.
   * If buffered samples carry `traceId`, filters to that trace; otherwise aggregates
   * the recorder's buffered samples as a single trace projection.
   */
  toObservabilityMetadata(traceId: string): LangfuseStageAttributes {
    const safeTraceId = sanitizeTraceId(traceId) ?? "unknown_trace";
    const samples = this.getSamples();
    const hasScopedTraceIds = samples.some((sample) => sample.traceId !== undefined);
    const relevant = hasScopedTraceIds
      ? samples.filter((sample) => sample.traceId === safeTraceId)
      : samples;

    const rawTotals: Partial<Record<PipelineStage, number>> = {};
    let coldStart = false;
    let hasError = false;
    let safeToolName: string | undefined;
    let safeSurface: string | undefined;

    for (const sample of relevant) {
      rawTotals[sample.stage] = (rawTotals[sample.stage] ?? 0) + sample.durationMs;
      if (sample.coldStart) coldStart = true;
      if (sample.status === "error") hasError = true;
      if (sample.toolName !== "unknown_tool") safeToolName = sample.toolName;
      if (sample.surface !== "unknown") safeSurface = sample.surface;
    }

    const stageDurationsMs: Partial<Record<PipelineStage, number>> = {};
    let totalDurationMs = 0;
    let dominantStage: PipelineStage | null = null;
    let dominantDurationMs = -1;

    for (const stage of PIPELINE_STAGES) {
      const raw = rawTotals[stage];
      if (raw === undefined) continue;
      const roundedMs = Math.max(0, Math.round(raw));
      stageDurationsMs[stage] = roundedMs;
      totalDurationMs += roundedMs;
      if (roundedMs > dominantDurationMs) {
        dominantDurationMs = roundedMs;
        dominantStage = stage;
      }
    }

    return {
      service: "frihet-mcp",
      traceId: safeTraceId,
      coldStart,
      totalDurationMs,
      dominantStage,
      stageDurationsMs,
      ...(safeToolName ? { toolName: safeToolName } : {}),
      ...(safeSurface ? { surface: safeSurface } : {}),
      hasError,
      sampleCount: relevant.length,
    };
  }

  private pushSample(sample: StageSpanRecord): void {
    this.buffer[this.writeCursor] = sample;
    this.writeCursor = (this.writeCursor + 1) % this.maxSamples;
    if (this.bufferedCount < this.maxSamples) {
      this.bufferedCount += 1;
    }
  }
}

export interface ScopedCacheKeyInput {
  workspaceScopeKey: string;
  credentialFingerprint: string;
}

export interface ScopedContextReadCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  nowMs?: () => number;
}

export interface ScopedCacheStats {
  hits: number;
  misses: number;
  coalesced: number;
  invalidations: number;
  evictions: number;
  size: number;
}

interface CacheEntry<T> {
  workspaceScopeKey: string;
  value: T;
  expiresAtMs: number;
}

interface InFlightEntry<T> {
  workspaceScopeKey: string;
  promise: Promise<T>;
}

function assertNonEmptyScopeToken(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`ScopedContextReadCache requires a non-empty ${fieldName}`);
  }
  return value;
}

function buildCompositeCacheKey(scope: ScopedCacheKeyInput): {
  compositeKey: string;
  workspaceScopeKey: string;
} {
  if (!scope || typeof scope !== "object") {
    throw new Error("ScopedContextReadCache requires a valid scope object");
  }
  const workspaceScopeKey = assertNonEmptyScopeToken(scope.workspaceScopeKey, "workspaceScopeKey");
  const credentialFingerprint = assertNonEmptyScopeToken(
    scope.credentialFingerprint,
    "credentialFingerprint",
  );
  // Hash the credential token so raw secrets are never retained in Map keys.
  const credentialDigestPrefix = sha256Hex(credentialFingerprint).slice(
    0,
    INTERNAL_CREDENTIAL_HASH_PREFIX_HEX,
  );
  return {
    compositeKey: JSON.stringify([workspaceScopeKey, credentialDigestPrefix]),
    workspaceScopeKey,
  };
}

/**
 * Opt-in fail-closed LRU + TTL cache for scoped business context reads.
 * Enforces strict `(workspaceScopeKey, credentialFingerprint)` isolation and
 * coalesces concurrent in-flight identical loads without cross-tenant sharing.
 */
export class ScopedContextReadCache<T = unknown> {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly nowMs: () => number;
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly inFlight = new Map<string, InFlightEntry<T>>();
  private readonly workspaceEpochs = new Map<string, number>();
  private clearEpoch = 0;

  private hits = 0;
  private misses = 0;
  private coalesced = 0;
  private invalidations = 0;
  private evictions = 0;

  constructor(options: ScopedContextReadCacheOptions = {}) {
    const maxEntries = options.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES;
    const ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError("maxEntries must be a positive integer");
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError("ttlMs must be a positive finite number");
    }
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.nowMs = options.nowMs ?? defaultWallNowMs;
  }

  get(scope: ScopedCacheKeyInput): T | undefined {
    const { compositeKey } = buildCompositeCacheKey(scope);
    const entry = this.entries.get(compositeKey);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }

    const now = this.nowMs();
    if (now >= entry.expiresAtMs) {
      this.entries.delete(compositeKey);
      this.evictions += 1;
      this.misses += 1;
      return undefined;
    }

    // Refresh LRU recency by moving entry to the Map tail.
    this.entries.delete(compositeKey);
    this.entries.set(compositeKey, entry);
    this.hits += 1;
    return entry.value;
  }

  set(scope: ScopedCacheKeyInput, value: T): void {
    const { compositeKey, workspaceScopeKey } = buildCompositeCacheKey(scope);
    const now = this.nowMs();

    this.evictExpiredEntries(now);

    if (this.entries.has(compositeKey)) {
      this.entries.delete(compositeKey);
    }

    while (this.entries.size >= this.maxEntries) {
      const lruKey = this.entries.keys().next().value;
      if (lruKey === undefined) break;
      this.entries.delete(lruKey);
      this.evictions += 1;
    }

    this.entries.set(compositeKey, {
      workspaceScopeKey,
      value,
      expiresAtMs: now + this.ttlMs,
    });
  }

  async getOrLoad(scope: ScopedCacheKeyInput, loader: () => Promise<T>): Promise<T> {
    const { compositeKey, workspaceScopeKey } = buildCompositeCacheKey(scope);
    const existing = this.entries.get(compositeKey);
    const now = this.nowMs();

    if (existing) {
      if (now < existing.expiresAtMs) {
        this.entries.delete(compositeKey);
        this.entries.set(compositeKey, existing);
        this.hits += 1;
        return existing.value;
      }
      this.entries.delete(compositeKey);
      this.evictions += 1;
    }

    const activeFlight = this.inFlight.get(compositeKey);
    if (activeFlight) {
      this.coalesced += 1;
      return activeFlight.promise;
    }

    this.misses += 1;
    const startEpoch = this.getWorkspaceEpoch(workspaceScopeKey);
    const startClearEpoch = this.clearEpoch;
    const flight: InFlightEntry<T> = {
      workspaceScopeKey,
      promise: undefined as unknown as Promise<T>,
    };

    flight.promise = (async () => {
      try {
        const loaded = await loader();
        // Only populate cache if neither clear() nor workspace invalidation happened mid-flight.
        if (this.clearEpoch === startClearEpoch && this.getWorkspaceEpoch(workspaceScopeKey) === startEpoch) {
          this.set(scope, loaded);
        }
        return loaded;
      } finally {
        if (this.inFlight.get(compositeKey) === flight) {
          this.inFlight.delete(compositeKey);
        }
      }
    })();

    this.inFlight.set(compositeKey, flight);
    return flight.promise;
  }

  invalidateWorkspace(workspaceScopeKey: string): number {
    const scopeKey = assertNonEmptyScopeToken(workspaceScopeKey, "workspaceScopeKey");
    this.workspaceEpochs.set(scopeKey, this.getWorkspaceEpoch(scopeKey) + 1);

    // Detach in-flight loads for this workspace so subsequent reads fetch post-mutation state.
    for (const [key, flight] of this.inFlight) {
      if (flight.workspaceScopeKey === scopeKey) {
        this.inFlight.delete(key);
      }
    }

    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.workspaceScopeKey === scopeKey) {
        this.entries.delete(key);
        removed += 1;
      }
    }

    this.invalidations += removed;
    return removed;
  }

  clear(): void {
    this.clearEpoch += 1;
    this.entries.clear();
    this.inFlight.clear();
    this.workspaceEpochs.clear();
  }

  getStats(): ScopedCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      coalesced: this.coalesced,
      invalidations: this.invalidations,
      evictions: this.evictions,
      size: this.entries.size,
    };
  }

  private evictExpiredEntries(now: number): void {
    for (const [key, entry] of this.entries) {
      if (now >= entry.expiresAtMs) {
        this.entries.delete(key);
        this.evictions += 1;
      }
    }
  }

  private getWorkspaceEpoch(workspaceScopeKey: string): number {
    return this.workspaceEpochs.get(workspaceScopeKey) ?? 0;
  }
}
