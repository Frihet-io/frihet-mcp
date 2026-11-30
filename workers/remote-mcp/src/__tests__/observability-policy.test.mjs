import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { unstable_readConfig } from "wrangler";
import { log } from "../../../../dist/logger.js";

// Use the Worker-locked Wrangler parser and environment inheritance rather
// than checking TOML text: OpenAI inherits its observability from the base.
for (const { profile, config, env } of [
  { profile: "full", config: "wrangler.toml" },
  { profile: "openai", config: "wrangler.toml", env: "openai" },
  { profile: "claude", config: "wrangler.claude.toml" },
]) {
  test(`${profile} keeps application logs without automatic request URL logs`, () => {
    const resolved = unstable_readConfig({
      config: fileURLToPath(new URL(`../../${config}`, import.meta.url)),
      ...(env ? { env } : {}),
    });

    assert.equal(resolved.observability.enabled, true);
    assert.notEqual(resolved.observability.logs?.enabled, false);
    // Invocation logs contain method + URL and bypass application redaction.
    // OAuth authorization query strings can carry state and PKCE material.
    assert.equal(resolved.observability.logs?.invocation_logs, false);
  });
}

test("normal HTTP completion still emits sanitized operational metadata", (t) => {
  const output = t.mock.method(console, "error", () => {});
  // The production fetch wrapper supplies these facts for an ordinary
  // authorization-page response; request URLs and bodies are not supplied.
  log({
    level: "info",
    message: "MCP HTTP request completed",
    operation: "http_request",
    durationMs: 12,
    metadata: { method: "GET", statusCode: 200 },
  });

  assert.equal(output.mock.callCount(), 1);
  const entry = JSON.parse(output.mock.calls[0].arguments[0]);
  assert.equal(entry.operation, "http_request");
  assert.equal(entry.durationMs, 12);
  assert.deepEqual(entry.metadata, { method: "GET", statusCode: 200 });
});
