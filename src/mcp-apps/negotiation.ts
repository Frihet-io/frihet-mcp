/**
 * SEP-1865 capability negotiation for MCP Apps UI hosts vs non-UI text clients.
 */

export const MCP_APP_EXTENSION_ID = "io.modelcontextprotocol/ui" as const;
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app" as const;
export const MCP_APP_PROTOCOL_VERSION = "2026-01-26" as const;

export const MCP_APP_CSP_META = Object.freeze({});

export type McpAppAdapterId =
  | "standard-mcp-app"
  | "chatgpt-bounded"
  | "antigravity-host"
  | "text-only";

export interface NegotiatedClientSurface {
  readonly supportsUi: boolean;
  readonly adapterId: McpAppAdapterId;
  readonly maxTextChars: number;
  readonly maxListItems: number;
}

function readUiMimeTypes(clientCapabilities: unknown): string[] {
  if (!clientCapabilities || typeof clientCapabilities !== "object") return [];
  const extensions = (clientCapabilities as { extensions?: unknown }).extensions;
  if (!extensions || typeof extensions !== "object") return [];
  const ui = (extensions as Record<string, unknown>)[MCP_APP_EXTENSION_ID];
  if (!ui || typeof ui !== "object") return [];
  const mimeTypes = (ui as { mimeTypes?: unknown }).mimeTypes;
  if (!Array.isArray(mimeTypes)) return [];
  return mimeTypes.filter((item): item is string => typeof item === "string");
}

/**
 * Inspect initialized MCP client capabilities and optional clientInfo.name to select
 * an optional UI adapter or clean non-UI fallback without coupling business data.
 */
export function negotiateMcpAppClient(
  clientCapabilities: unknown,
  clientName?: string,
): NegotiatedClientSurface {
  const mimeTypes = readUiMimeTypes(clientCapabilities);
  const supportsUi = mimeTypes.some((mime) => mime.toLowerCase().startsWith(MCP_APP_MIME_TYPE));

  if (!supportsUi) {
    return {
      supportsUi: false,
      adapterId: "text-only",
      maxTextChars: 4200,
      maxListItems: 25,
    };
  }

  const normalizedName = (clientName ?? "").toLowerCase();
  if (/chatgpt|openai/u.test(normalizedName)) {
    return {
      supportsUi: true,
      adapterId: "chatgpt-bounded",
      // ChatGPT passes structuredContent to model context; keep compact caps.
      maxTextChars: 2400,
      maxListItems: 10,
    };
  }
  if (/antigravity|gemini/u.test(normalizedName)) {
    return {
      supportsUi: true,
      adapterId: "antigravity-host",
      maxTextChars: 3600,
      maxListItems: 20,
    };
  }
  return {
    supportsUi: true,
    adapterId: "standard-mcp-app",
    maxTextChars: 3600,
    maxListItems: 25,
  };
}
