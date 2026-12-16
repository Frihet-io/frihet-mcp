/**
 * Response adapters wrapping shared MCP App view models into bounded MCP
 * `CallToolResult` payloads (`content` fallback + bounded `structuredContent`).
 */

import type { NegotiatedClientSurface } from "./negotiation.js";
import type { McpAppEnvelopeBase, McpAppSurfaceId } from "./view-model.js";

export interface AdaptedToolResult {
  readonly content: Array<{ readonly type: "text"; readonly text: string }>;
  readonly structuredContent: Record<string, unknown>;
  readonly isError?: boolean;
  readonly _meta?: Record<string, unknown>;
  readonly metrics: {
    readonly textBytes: number;
    readonly structuredBytes: number;
    readonly totalBytes: number;
    readonly estimatedTokens: number;
    readonly adapterId: NegotiatedClientSurface["adapterId"];
  };
}

function clampText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const note = "\n\n… [Output bounded for context efficiency; paginate with limit/offset.]";
  return `${text.slice(0, Math.max(0, maxChars - note.length)).trimEnd()}${note}`;
}

function compactRowsForBoundedHost(data: unknown): unknown {
  if (!data || typeof data !== "object") return data;
  const obj = data as Record<string, unknown>;
  if (!Array.isArray(obj.rows)) return data;
  const compactRows = obj.rows.map((row) => {
    if (!row || typeof row !== "object") return row;
    const r = row as Record<string, unknown>;
    return {
      id: r.id,
      cells: r.cells,
      status: r.status,
      ...(r.overdueDays !== undefined && r.overdueDays !== 0 ? { overdueDays: r.overdueDays } : {}),
      ...(typeof r.paidRatio === "number" ? { paidRatio: r.paidRatio } : {}),
      ...(r.paidAmount && (r.paidAmount as { kind?: string }).kind === "value" ? { paidAmount: r.paidAmount } : {}),
      ...(r.deliveryContinuity ? { deliveryContinuity: r.deliveryContinuity } : {}),
    };
  });
  return { ...obj, rows: compactRows };
}

/**
 * Produce a consistent `CallToolResult` for both UI-capable MCP Apps hosts and
 * plain-text MCP hosts (e.g. Claude Code CLI), measuring byte and token footprint.
 */
export function adaptMcpAppToolResult<
  TSurface extends McpAppSurfaceId,
  TPayload,
>(
  viewModel: McpAppEnvelopeBase<TSurface, TPayload>,
  textFallback: string,
  negotiated: NegotiatedClientSurface,
  extraMeta?: Record<string, unknown>,
): AdaptedToolResult {
  const boundedText = clampText(textFallback, negotiated.maxTextChars);
  const compactData = negotiated.adapterId === "chatgpt-bounded"
    ? compactRowsForBoundedHost(viewModel.data)
    : viewModel.data;
  const structuredContent = {
    ...viewModel,
    data: compactData,
    _adapter: negotiated.adapterId,
  } as unknown as Record<string, unknown>;

  const encoder = new TextEncoder();
  const textBytes = encoder.encode(boundedText).byteLength;
  const structuredBytes = encoder.encode(JSON.stringify(structuredContent)).byteLength;
  const totalBytes = textBytes + structuredBytes;

  return {
    content: [{ type: "text", text: boundedText }],
    structuredContent,
    ...(viewModel.state === "error" || viewModel.state === "denied" || viewModel.state === "expired"
      ? { isError: false }
      : {}),
    ...(extraMeta && Object.keys(extraMeta).length > 0 ? { _meta: extraMeta } : {}),
    metrics: {
      textBytes,
      structuredBytes,
      totalBytes,
      estimatedTokens: Math.ceil(totalBytes / 4),
      adapterId: negotiated.adapterId,
    },
  };
}
