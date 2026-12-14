/**
 * OpenAI Widget-Origin Migration (2026-12-15) audit & deterministic origin helpers (#351).
 *
 * OpenAI computes sandbox widget origins as:
 *   https://mcp-endpoint-<first 32 hex chars of SHA-256(mcpServerUrl)>.web-sandbox.oaiusercontent.com
 *
 * Our reviewed v6 OpenAI connector registers 0 widgets (`N/A` unaffected).
 * Our 4 opt-in SEP-1865 MCP Apps use strict `default-src 'none'; connect-src 'none'`,
 * empty `_meta.ui.csp: {}`, zero custom `_meta.ui.domain` / `openai/widgetDomain`,
 * and zero browser storage, so they have zero legacy widget-origin dependencies.
 */

export interface WidgetOriginReadinessReport {
  readonly compatible: boolean;
  readonly usesLegacyDomainMeta: boolean;
  readonly hasStrictCsp: boolean;
  readonly hasEmptyConnectDomains: boolean;
  readonly usesBrowserStorage: boolean;
  readonly hasExternalUrls: boolean;
  readonly issues: readonly string[];
}

/**
 * Derive OpenAI's deterministic sandbox origin for an exact configured MCP server URL.
 */
export async function computeOpenAiGeneratedWidgetOrigin(mcpServerUrl: string): Promise<string> {
  const bytes = new TextEncoder().encode(mcpServerUrl);
  const webCrypto = (globalThis as unknown as {
    crypto: { subtle: { digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer> } };
  }).crypto;
  const digest = await webCrypto.subtle.digest("SHA-256", bytes);
  const hex32 = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 32);
  return `https://mcp-endpoint-${hex32}.web-sandbox.oaiusercontent.com`;
}

/**
 * Audit a rendered MCP App HTML document and resource `_meta` against OpenAI's
 * December 15, 2026 widget-origin migration requirements.
 */
export function auditMcpAppWidgetOriginReadiness(
  html: string,
  resourceMeta?: Record<string, unknown>,
): WidgetOriginReadinessReport {
  const issues: string[] = [];
  const uiMeta = (resourceMeta?.ui && typeof resourceMeta.ui === "object"
    ? resourceMeta.ui
    : undefined) as Record<string, unknown> | undefined;

  const usesLegacyDomainMeta = Boolean(
    resourceMeta?.["openai/widgetDomain"] !== undefined ||
    uiMeta?.domain !== undefined,
  );
  if (usesLegacyDomainMeta) {
    issues.push("Legacy widget domain metadata (_meta.ui.domain / openai/widgetDomain) is forbidden.");
  }

  const cspMeta = (uiMeta?.csp && typeof uiMeta.csp === "object"
    ? uiMeta.csp
    : undefined) as Record<string, unknown> | undefined;
  const connectDomains = Array.isArray(cspMeta?.connectDomains) ? cspMeta.connectDomains : [];
  const resourceDomains = Array.isArray(cspMeta?.resourceDomains) ? cspMeta.resourceDomains : [];
  const hasEmptyConnectDomains = connectDomains.length === 0 && resourceDomains.length === 0;
  if (!hasEmptyConnectDomains) {
    issues.push("External connectDomains/resourceDomains declared; wildcard or origin-coupled allowances are not needed.");
  }

  const hasStrictCsp =
    html.includes("default-src 'none'") &&
    html.includes("connect-src 'none'") &&
    html.includes("form-action 'none'");
  if (!hasStrictCsp) {
    issues.push("HTML document lacks strict default-src 'none' / connect-src 'none' / form-action 'none' CSP.");
  }

  const usesBrowserStorage = /\b(localStorage|sessionStorage|indexedDB|document\.cookie)\b/u.test(html);
  if (usesBrowserStorage) {
    issues.push("HTML document references browser storage or cookies, which reset across generated widget origins.");
  }

  const hasExternalUrls = /https?:\/\//iu.test(html);
  if (hasExternalUrls) {
    issues.push("HTML document embeds external HTTP(S) URLs.");
  }

  return {
    compatible: issues.length === 0,
    usesLegacyDomainMeta,
    hasStrictCsp,
    hasEmptyConnectDomains,
    usesBrowserStorage,
    hasExternalUrls,
    issues,
  };
}
