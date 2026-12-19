interface Env {
  OAUTH_KV: KVNamespace;
  MCP_OBJECT: DurableObjectNamespace;
  OAUTH_STATE: DurableObjectNamespace;
  COOKIE_ENCRYPTION_KEY: string;
  FIREBASE_PROJECT_ID: string;
  FRIHET_API_BASE: string;
  FRIHET_OAUTH_API_KEY: string;
  PUBLIC_JWK_CACHE_KV: KVNamespace;
  /** Set to "true" to activate OpenAI-safe profile (strips gov IDs, fixes annotations) */
  FRIHET_OPENAI_MODE: "true" | "false";
  FRIHET_CLAUDE_MODE?: "true" | "false";
  FRIHET_CLAUDE_OAUTH_API_KEY?: string;
  /** Full-profile (mcp.frihet.io) lifecycle credential; read only while full-oauth-release-contract.json is ready. */
  FRIHET_FULL_OAUTH_API_KEY?: string;
  /** Private legacy QA UID array or strict {version:1,mode:"qa"|"customers",qaUids:[...]}. */
  FRIHET_CLAUDE_QA_UIDS?: string;
  /** Set to "grouped" to activate progressive-disclosure tool exposure (default "full" = unchanged) */
  FRIHET_TOOL_MODE?: string;
  /** Langfuse observability — self-hosted at https://langfuse.frihet.io */
  LANGFUSE_PUBLIC_KEY?: string;
  LANGFUSE_SECRET_KEY?: string;
  LANGFUSE_BASE_URL?: string;
  /**
   * Static assets binding for public/ directory.
   * Used to serve releases.json and other static AI-discoverability files.
   * Declared in wrangler.toml [assets] section.
   */
  ASSETS?: Fetcher;
  /**
   * Release-pipeline provenance — injected by
   * `.github/workflows/release-mcp-npm.yml` via `wrangler deploy --var ...`.
   * Absent / malformed → `readReleaseMeta` reports "unknown" and
   * `/health` does not lie about provenance it cannot prove.
   * @see ./src/release-meta.ts
   */
  RELEASE_SOURCE_SHA?: string;
  RELEASE_VERSION?: string;
}
