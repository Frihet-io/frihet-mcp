/**
 * In-memory tool usage metrics for the Frihet MCP server.
 *
 * Tracks per-tool call counts, error counts, and average duration.
 * Metrics are logged on graceful shutdown (SIGINT/SIGTERM in Node.js)
 * or can be retrieved at any time via getMetrics().
 */

import { log } from "./logger.js";
import {
  ToolStageSpanRecorder,
  type LangfuseStageAttributes,
  type PipelineStage,
  type RecorderStageSummary,
} from "./telemetry-spans.js";

// Declared to avoid TS errors in Workers environment where `process` is not typed
declare const process: { env?: Record<string, string | undefined>; on?: (event: string, handler: () => void) => void; exit?: (code: number) => void } | undefined;

interface ToolStats {
  calls: number;
  errors: number;
  totalMs: number;
}

const toolStats = new Map<string, ToolStats>();
const startTime = Date.now();
const runtimeStageRecorder = new ToolStageSpanRecorder({ maxSamples: 500 });
const seenColdTools = new Set<string>();
const seenColdAuthTools = new Set<string>();

/**
 * Optional non-PII session check hook used by local benchmarks to measure
 * authentic `auth_session` latency without adding network sinks to `src/`.
 */
let runtimeAuthSessionHook: ((toolName: string, coldStart: boolean) => Promise<void> | void) | undefined;

export function setRuntimeAuthSessionHook(
  hook?: (toolName: string, coldStart: boolean) => Promise<void> | void,
): void {
  runtimeAuthSessionHook = hook;
}

/**
 * Measure the `auth_session` pipeline stage with accurate per-tool coldStart
 * tracking while remaining a microsecond no-op when no hook is registered.
 */
export async function measureRuntimeAuthStage(
  toolName: string,
  surface = "mcp_tool",
  traceId?: string,
): Promise<void> {
  const coldStart = !seenColdAuthTools.has(toolName);
  if (coldStart) seenColdAuthTools.add(toolName);
  await runtimeStageRecorder.measureStage(
    "auth_session",
    { toolName, coldStart, surface, traceId },
    async () => {
      if (runtimeAuthSessionHook) {
        await runtimeAuthSessionHook(toolName, coldStart);
      }
    },
  );
}

/**
 * Measure a live MCP runtime pipeline stage (`upstream_api`, `domain_fiscal_transform`,
 * `policy_redaction`, `mcp_wire_serialize`, `auth_session`) using the shared
 * bounded non-PII `ToolStageSpanRecorder`.
 */
export async function measureRuntimeToolStage<T>(
  stage: PipelineStage,
  toolName: string,
  fn: () => T | Promise<T>,
  surface = "mcp_tool",
  traceId?: string,
): Promise<T> {
  const coldStart = stage === "upstream_api" && !seenColdTools.has(toolName);
  if (coldStart) seenColdTools.add(toolName);
  return runtimeStageRecorder.measureStage(stage, { toolName, coldStart, surface, traceId }, fn);
}

/**
 * Measure a synchronous runtime block cleanly under a pipeline stage span.
 */
export function measureRuntimeStageSync<T>(
  stage: PipelineStage,
  toolName: string,
  fn: () => T,
  surface = "mcp_tool",
  traceId?: string,
): T {
  const span = runtimeStageRecorder.startSpan(stage, { toolName, coldStart: false, surface, traceId });
  try {
    const out = fn();
    span.end("ok");
    return out;
  } catch (err) {
    span.end("error");
    throw err;
  }
}

export function getRuntimeStageTelemetry(): RecorderStageSummary {
  return runtimeStageRecorder.getStageStats();
}

export function getRuntimeLangfuseStageAttributes(traceId: string): LangfuseStageAttributes {
  return runtimeStageRecorder.toObservabilityMetadata(traceId);
}

export function resetRuntimeStageTelemetry(): void {
  runtimeStageRecorder.clear();
  seenColdTools.clear();
  seenColdAuthTools.clear();
}

/**
 * Record a completed tool call.
 */
export function recordToolCall(
  tool: string,
  durationMs: number,
  success: boolean,
): void {
  let stats = toolStats.get(tool);
  if (!stats) {
    stats = { calls: 0, errors: 0, totalMs: 0 };
    toolStats.set(tool, stats);
  }

  stats.calls++;
  stats.totalMs += durationMs;
  if (!success) {
    stats.errors++;
  }
}

/**
 * Get current metrics snapshot.
 */
export function getMetrics(): {
  tools: Record<string, { calls: number; errors: number; avgMs: number }>;
  uptime: number;
  stageTelemetry: RecorderStageSummary;
} {
  const tools: Record<string, { calls: number; errors: number; avgMs: number }> = {};

  for (const [name, stats] of toolStats) {
    tools[name] = {
      calls: stats.calls,
      errors: stats.errors,
      avgMs: stats.calls > 0 ? Math.round(stats.totalMs / stats.calls) : 0,
    };
  }

  return {
    tools,
    uptime: Math.round((Date.now() - startTime) / 1000),
    stageTelemetry: runtimeStageRecorder.getStageStats(),
  };
}

/**
 * Log the final metrics summary. Called on graceful shutdown.
 */
function logMetricsSummary(): void {
  const metrics = getMetrics();
  const totalCalls = Object.values(metrics.tools).reduce((sum, t) => sum + t.calls, 0);
  const totalErrors = Object.values(metrics.tools).reduce((sum, t) => sum + t.errors, 0);

  if (totalCalls === 0) {
    log({
      level: "info",
      message: `Shutdown after ${metrics.uptime}s — no tool calls recorded`,
      operation: "shutdown_metrics",
      metadata: { uptime: metrics.uptime },
    });
    return;
  }

  log({
    level: "info",
    message: `Shutdown after ${metrics.uptime}s — ${totalCalls} calls, ${totalErrors} errors`,
    operation: "shutdown_metrics",
    metadata: metrics,
  });
}

/**
 * Register shutdown handlers (Node.js only).
 * In Workers, metrics are per-request and logged via console automatically.
 */
export function registerShutdownHook(): void {
  if (typeof process !== "undefined" && process?.on && process?.exit) {
    const exit = process.exit;
    const handler = () => {
      logMetricsSummary();
      exit(0);
    };

    process.on("SIGINT", handler);
    process.on("SIGTERM", handler);
  }
}
