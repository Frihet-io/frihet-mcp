/**
 * Scoped runtime cache wrapper around `ScopedContextReadCache` for `getBusinessContext`
 * across Frihet MCP Apps and operational briefs.
 *
 * Isolation & safety guarantees:
 * - Zero `node:*` imports, zero timers, zero global mutable state across client instances (`WeakMap`).
 * - Keyed by `(workspaceScopeKey, derivedCredentialFingerprint)` via `ScopedContextReadCache`.
 * - Opts in automatically for `FrihetClient`, `DemoFrihetClient`, or clients explicitly flagging
 *   `enableScopedContextCache: true`, avoiding cross-test surprises on stateless object-literal mocks.
 */

import type { IFrihetClient } from "../client-interface.js";
import {
  deriveCredentialFingerprint,
  ScopedContextReadCache,
  type ScopedCacheStats,
} from "../telemetry-spans.js";
import { isDemoClientInstance } from "./view-model.js";

export interface ScopedContextClientHints {
  readonly enableScopedContextCache?: boolean;
  readonly cacheScopeKey?: string;
  readonly cacheCredentialToken?: string;
  readonly apiKey?: string;
}

interface ClientCacheSlot {
  readonly cache: ScopedContextReadCache<Record<string, unknown>>;
  readonly defaultWorkspaceKey: string;
  readonly defaultFingerprint: string;
}

const clientContextCaches = new WeakMap<object, ClientCacheSlot>();
let syntheticSlotCounter = 0;

function shouldCacheClient(client: IFrihetClient): boolean {
  const hinted = client as unknown as ScopedContextClientHints;
  if (hinted.enableScopedContextCache === true) return true;
  if (hinted.enableScopedContextCache === false) return false;
  if (isDemoClientInstance(client)) return true;
  return client.constructor?.name === "FrihetClient";
}

function resolveClientCacheSlot(client: IFrihetClient): ClientCacheSlot {
  const keyObj = client as unknown as object;
  const existing = clientContextCaches.get(keyObj);
  if (existing) return existing;

  const hinted = client as unknown as ScopedContextClientHints;
  const rawCred =
    typeof hinted.cacheCredentialToken === "string" && hinted.cacheCredentialToken.trim()
      ? hinted.cacheCredentialToken.trim()
      : typeof hinted.apiKey === "string" && hinted.apiKey.trim()
        ? hinted.apiKey.trim()
        : `client_instance_${++syntheticSlotCounter}`;
  const defaultWorkspaceKey =
    typeof hinted.cacheScopeKey === "string" && hinted.cacheScopeKey.trim()
      ? hinted.cacheScopeKey.trim()
      : isDemoClientInstance(client)
        ? "demo_workspace"
        : `ws_${syntheticSlotCounter}`;

  const slot: ClientCacheSlot = {
    cache: new ScopedContextReadCache<Record<string, unknown>>({ maxEntries: 64, ttlMs: 30_000 }),
    defaultWorkspaceKey,
    defaultFingerprint: deriveCredentialFingerprint(rawCred),
  };
  clientContextCaches.set(keyObj, slot);
  return slot;
}

export async function getCachedBusinessContext(
  client: IFrihetClient,
  overrideScope?: { readonly workspaceScopeKey?: string; readonly credentialToken?: string },
): Promise<Record<string, unknown>> {
  if (!shouldCacheClient(client) && !overrideScope) {
    return client.getBusinessContext();
  }
  const slot = resolveClientCacheSlot(client);
  const workspaceScopeKey = overrideScope?.workspaceScopeKey?.trim() || slot.defaultWorkspaceKey;
  const credentialFingerprint = overrideScope?.credentialToken?.trim()
    ? deriveCredentialFingerprint(overrideScope.credentialToken.trim())
    : slot.defaultFingerprint;

  return slot.cache.getOrLoad(
    { workspaceScopeKey, credentialFingerprint },
    () => client.getBusinessContext(),
  );
}

export function invalidateCachedBusinessContext(
  client: IFrihetClient,
  workspaceScopeKey?: string,
): number {
  const slot = clientContextCaches.get(client as unknown as object);
  if (!slot) return 0;
  return slot.cache.invalidateWorkspace(workspaceScopeKey?.trim() || slot.defaultWorkspaceKey);
}

export function getClientContextCacheStats(client: IFrihetClient): ScopedCacheStats | null {
  const slot = clientContextCaches.get(client as unknown as object);
  return slot ? slot.cache.getStats() : null;
}
