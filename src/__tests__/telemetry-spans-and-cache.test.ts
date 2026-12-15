import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  PIPELINE_STAGES,
  ScopedContextReadCache,
  ToolStageSpanRecorder,
  deriveCredentialFingerprint,
  sha256Hex,
} from "../telemetry-spans.js";

function createFakeClock(initialMs = 1_000): {
  now: () => number;
  advance: (deltaMs: number) => void;
  set: (valueMs: number) => void;
} {
  let current = initialMs;
  return {
    now: () => current,
    advance: (deltaMs: number) => {
      current += deltaMs;
    },
    set: (valueMs: number) => {
      current = valueMs;
    },
  };
}

describe("sha256Hex & deriveCredentialFingerprint", () => {
  test("sha256Hex matches node:crypto across empty, ASCII, multi-byte, and multi-block inputs", () => {
    const samples = [
      "",
      "frh_live_sample_token_001",
      "facturación-españa-ñ-€-🚀",
      "x".repeat(200),
    ];
    for (const sample of samples) {
      const expected = createHash("sha256").update(sample, "utf8").digest("hex");
      assert.equal(sha256Hex(sample), expected);
    }
  });

  test("deriveCredentialFingerprint returns bounded hex prefix without raw credential", () => {
    const raw = "frh_secret_key_for_tenant_alpha";
    const fp = deriveCredentialFingerprint(raw);
    assert.equal(fp.length, 16);
    assert.match(fp, /^[0-9a-f]{16}$/);
    assert.equal(fp.includes("frh_secret"), false);
    assert.equal(fp, createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 16));

    assert.throws(() => deriveCredentialFingerprint("   "), /non-empty/);
    assert.throws(() => deriveCredentialFingerprint(raw, 4), RangeError);
  });
});

describe("ToolStageSpanRecorder", () => {
  test("records all 5 canonical stages with accurate cold vs warm percentiles and dominantStage", async () => {
    const clock = createFakeClock(0);
    const recorder = new ToolStageSpanRecorder({ maxSamples: 100, nowMs: clock.now });

    // Simulate 1 cold request where upstream_api dominates (12.5s vs 4ms policy_redaction)
    const authSpan = recorder.startSpan("auth_session", {
      toolName: "get_business_context",
      coldStart: true,
      surface: "remote",
    });
    clock.advance(45);
    authSpan.end("ok");

    await recorder.measureStage(
      "upstream_api",
      { toolName: "get_business_context", coldStart: true, surface: "remote" },
      async () => {
        clock.advance(12_500);
      },
    );

    await recorder.measureStage(
      "domain_fiscal_transform",
      { toolName: "get_business_context", coldStart: true, surface: "remote" },
      () => {
        clock.advance(12);
      },
    );

    await recorder.measureStage(
      "policy_redaction",
      { toolName: "get_business_context", coldStart: true, surface: "remote" },
      () => {
        clock.advance(4);
      },
    );

    await recorder.measureStage(
      "mcp_wire_serialize",
      { toolName: "get_business_context", coldStart: true, surface: "remote" },
      () => {
        clock.advance(3);
      },
    );

    // Simulate 19 warm upstream_api calls (20ms..38ms) so warm vs cold p95 diverge clearly
    for (let i = 0; i < 19; i += 1) {
      await recorder.measureStage(
        "upstream_api",
        { toolName: "get_business_context", coldStart: false, surface: "remote" },
        () => {
          clock.advance(20 + i);
        },
      );
    }

    const summary = recorder.getStageStats();
    assert.equal(summary.totalSamples, 24);
    assert.equal(summary.dominantStage, "upstream_api");

    const upstream = summary.stages.upstream_api;
    assert.equal(upstream.count, 20);
    assert.equal(upstream.coldCount, 1);
    assert.equal(upstream.warmCount, 19);
    assert.equal(upstream.coldP95Ms, 12_500);
    assert.equal(upstream.warmP95Ms, 38);
    assert.equal(upstream.p50Ms, 29);
    assert.equal(upstream.p95Ms, 38);
    assert.equal(upstream.maxMs, 12_500);

    const redaction = summary.stages.policy_redaction;
    assert.equal(redaction.count, 1);
    assert.equal(redaction.coldCount, 1);
    assert.equal(redaction.warmCount, 0);
    assert.equal(redaction.coldP95Ms, 4);
    assert.equal(redaction.warmP95Ms, null);

    for (const stage of PIPELINE_STAGES) {
      assert.ok(stage in summary.stages);
    }
  });

  test("records error status on thrown error, keeps end() idempotent, and rejects invalid stage", async () => {
    const clock = createFakeClock(100);
    const recorder = new ToolStageSpanRecorder({ nowMs: clock.now });

    const span = recorder.startSpan("auth_session", {
      toolName: "list_invoices",
      coldStart: false,
      surface: "stdio",
    });
    clock.advance(15);
    const first = span.end("ok");
    clock.advance(100);
    const second = span.end("error");
    assert.equal(first.durationMs, 15);
    assert.equal(second, first);
    assert.equal(recorder.sampleCount, 1);

    await assert.rejects(
      () =>
        recorder.measureStage(
          "upstream_api",
          { toolName: "list_invoices", coldStart: false, surface: "stdio" },
          async () => {
            clock.advance(320);
            throw new Error("upstream 503");
          },
        ),
      /upstream 503/,
    );

    const stats = recorder.getStageStats();
    assert.equal(stats.stages.upstream_api.count, 1);
    assert.equal(stats.stages.upstream_api.errorCount, 1);
    assert.equal(stats.stages.upstream_api.p50Ms, 320);

    assert.throws(
      () => recorder.startSpan("not_a_stage" as never),
      RangeError,
    );
    assert.throws(() => new ToolStageSpanRecorder({ maxSamples: 0 }), RangeError);
  });

  test("evicts oldest samples when bounded ring buffer overflows", () => {
    const clock = createFakeClock(0);
    const recorder = new ToolStageSpanRecorder({ maxSamples: 4, nowMs: clock.now });

    for (let i = 1; i <= 6; i += 1) {
      const span = recorder.startSpan("upstream_api", {
        toolName: "get_invoice",
        coldStart: i === 1,
        surface: "stdio",
      });
      clock.advance(i * 10);
      span.end("ok");
    }

    assert.equal(recorder.sampleCount, 4);
    const samples = recorder.getSamples();
    assert.deepEqual(
      samples.map((s) => s.durationMs),
      [30, 40, 50, 60],
    );
    const stats = recorder.getStageStats();
    assert.equal(stats.totalSamples, 4);
    assert.equal(stats.stages.upstream_api.coldCount, 0);
    assert.equal(stats.stages.upstream_api.warmCount, 4);
  });

  test("projects strictly bounded non-PII LangfuseStageAttributes in toObservabilityMetadata", async () => {
    const clock = createFakeClock(0);
    const recorder = new ToolStageSpanRecorder({ nowMs: clock.now });

    // Inject extra PII fields via unsafe cast to prove allowlist projection drops them.
    const unsafeContext = {
      toolName: "get_business_context",
      coldStart: true,
      surface: "claude",
      traceId: "trace-req-001",
      userId: "usr_secret_999",
      workspaceId: "ws_secret_888",
      email: "owner@example.com",
      nif: "B12345678",
      input: { secretArg: "do-not-leak" },
      output: { iban: "ES9121000418450200051332" },
    } as never;

    await recorder.measureStage("auth_session", unsafeContext, () => {
      clock.advance(14.6);
    });
    await recorder.measureStage("upstream_api", unsafeContext, () => {
      clock.advance(1250.4);
    });

    // Add another trace to confirm traceId isolation in toObservabilityMetadata.
    await recorder.measureStage(
      "policy_redaction",
      { toolName: "list_clients", coldStart: false, surface: "stdio", traceId: "trace-req-002" },
      () => {
        clock.advance(5);
      },
    );

    const attrs = recorder.toObservabilityMetadata("trace-req-001");
    assert.equal(attrs.service, "frihet-mcp");
    assert.equal(attrs.traceId, "trace-req-001");
    assert.equal(attrs.coldStart, true);
    assert.equal(attrs.toolName, "get_business_context");
    assert.equal(attrs.surface, "claude");
    assert.equal(attrs.dominantStage, "upstream_api");
    assert.equal(attrs.hasError, false);
    assert.equal(attrs.sampleCount, 2);
    assert.deepEqual(attrs.stageDurationsMs, {
      auth_session: 15,
      upstream_api: 1250,
    });
    assert.equal(attrs.totalDurationMs, 1265);
    assert.equal(Number.isInteger(attrs.stageDurationsMs.auth_session), true);
    assert.equal(Number.isInteger(attrs.stageDurationsMs.upstream_api), true);

    const serialized = JSON.stringify(attrs);
    for (const forbidden of [
      "usr_secret_999",
      "ws_secret_888",
      "owner@example.com",
      "B12345678",
      "do-not-leak",
      "ES9121000418450200051332",
    ]) {
      assert.equal(serialized.includes(forbidden), false);
    }

    // Even PII placed directly into toolName/surface/traceId is rejected.
    const piiRecorder = new ToolStageSpanRecorder({ nowMs: clock.now });
    await piiRecorder.measureStage(
      "auth_session",
      {
        toolName: "owner@example.com",
        surface: "NIF B12345678",
        traceId: "user@example.com",
      },
      () => {
        clock.advance(2);
      },
    );
    const piiAttrs = piiRecorder.toObservabilityMetadata("user@example.com");
    assert.equal(piiAttrs.traceId, "unknown_trace");
    assert.equal(piiAttrs.toolName, undefined);
    assert.equal(piiAttrs.surface, undefined);
  });
});

describe("ScopedContextReadCache", () => {
  test("returns cache hits before TTL expiry and evicts after TTL using fake clock", () => {
    const clock = createFakeClock(10_000);
    const cache = new ScopedContextReadCache<{ fiscalYear: number }>({
      maxEntries: 16,
      ttlMs: 5_000,
      nowMs: clock.now,
    });

    const scope = { workspaceScopeKey: "ws_1", credentialFingerprint: "fp_aaa" };
    cache.set(scope, { fiscalYear: 2026 });

    clock.advance(4_999);
    assert.deepEqual(cache.get(scope), { fiscalYear: 2026 });

    clock.advance(1); // t = 15_000 -> expired
    assert.equal(cache.get(scope), undefined);

    const stats = cache.getStats();
    assert.equal(stats.hits, 1);
    assert.equal(stats.misses, 1);
    assert.equal(stats.evictions, 1);
    assert.equal(stats.size, 0);
  });

  test("evicts least-recently-used entry when capacity is reached", () => {
    const clock = createFakeClock(1_000);
    const cache = new ScopedContextReadCache<string>({
      maxEntries: 2,
      ttlMs: 30_000,
      nowMs: clock.now,
    });

    const a = { workspaceScopeKey: "ws_1", credentialFingerprint: "fp_a" };
    const b = { workspaceScopeKey: "ws_1", credentialFingerprint: "fp_b" };
    const c = { workspaceScopeKey: "ws_1", credentialFingerprint: "fp_c" };

    cache.set(a, "val-a");
    cache.set(b, "val-b");
    // Access `a` so `b` becomes LRU
    assert.equal(cache.get(a), "val-a");

    cache.set(c, "val-c");
    assert.equal(cache.get(b), undefined);
    assert.equal(cache.get(a), "val-a");
    assert.equal(cache.get(c), "val-c");

    const stats = cache.getStats();
    assert.equal(stats.size, 2);
    assert.equal(stats.evictions, 1);
  });

  test("coalesces concurrent in-flight getOrLoad calls so loader runs once and isolates failures", async () => {
    const clock = createFakeClock(5_000);
    const cache = new ScopedContextReadCache<{ company: string }>({
      ttlMs: 30_000,
      nowMs: clock.now,
    });

    const scope = { workspaceScopeKey: "ws_coalesce", credentialFingerprint: "fp_1" };
    let loaderCalls = 0;
    let releaseLoader!: (val: { company: string }) => void;
    const gate = new Promise<{ company: string }>((resolve) => {
      releaseLoader = resolve;
    });

    const loader = () => {
      loaderCalls += 1;
      return gate;
    };

    const pending = [
      cache.getOrLoad(scope, loader),
      cache.getOrLoad(scope, loader),
      cache.getOrLoad(scope, loader),
      cache.getOrLoad(scope, loader),
    ];

    assert.equal(loaderCalls, 1);
    releaseLoader({ company: "Frihet Demo SL" });

    const results = await Promise.all(pending);
    for (const item of results) {
      assert.deepEqual(item, { company: "Frihet Demo SL" });
    }

    // Subsequent read hits cache without calling loader again.
    const cached = await cache.getOrLoad(scope, loader);
    assert.deepEqual(cached, { company: "Frihet Demo SL" });
    assert.equal(loaderCalls, 1);

    const stats = cache.getStats();
    assert.equal(stats.misses, 1);
    assert.equal(stats.coalesced, 3);
    assert.equal(stats.hits, 1);
    assert.equal(stats.size, 1);

    // Errors are not cached and clean up inFlight for retry.
    const errScope = { workspaceScopeKey: "ws_err", credentialFingerprint: "fp_err" };
    let attempts = 0;
    await assert.rejects(
      () =>
        Promise.all([
          cache.getOrLoad(errScope, async () => {
            attempts += 1;
            throw new Error("transient failure");
          }),
          cache.getOrLoad(errScope, async () => {
            attempts += 1;
            return { company: "unexpected" };
          }),
        ]),
      /transient failure/,
    );
    assert.equal(attempts, 1);
    const recovered = await cache.getOrLoad(errScope, async () => {
      attempts += 1;
      return { company: "Recovered SL" };
    });
    assert.equal(attempts, 2);
    assert.deepEqual(recovered, { company: "Recovered SL" });
  });

  test("invalidateWorkspace clears all entries for target workspace and prevents mid-flight stale write", async () => {
    const clock = createFakeClock(2_000);
    const cache = new ScopedContextReadCache<string>({
      ttlMs: 30_000,
      nowMs: clock.now,
    });

    const ws1UserA = { workspaceScopeKey: "ws_alpha", credentialFingerprint: "fp_a" };
    const ws1UserB = { workspaceScopeKey: "ws_alpha", credentialFingerprint: "fp_b" };
    const ws2UserA = { workspaceScopeKey: "ws_beta", credentialFingerprint: "fp_a" };

    cache.set(ws1UserA, "alpha-a-v1");
    cache.set(ws1UserB, "alpha-b-v1");
    cache.set(ws2UserA, "beta-a-v1");

    const removed = cache.invalidateWorkspace("ws_alpha");
    assert.equal(removed, 2);
    assert.equal(cache.get(ws1UserA), undefined);
    assert.equal(cache.get(ws1UserB), undefined);
    assert.equal(cache.get(ws2UserA), "beta-a-v1");
    assert.equal(cache.getStats().invalidations, 2);

    // Mid-flight invalidation race guard:
    let resolveStale!: (value: string) => void;
    const staleLoad = cache.getOrLoad(
      ws1UserA,
      () =>
        new Promise<string>((resolve) => {
          resolveStale = resolve;
        }),
    );

    // Mutation occurs while load is in-flight!
    cache.invalidateWorkspace("ws_alpha");
    resolveStale("stale-pre-mutation");
    assert.equal(await staleLoad, "stale-pre-mutation");

    // Cache must NOT have stored the stale pre-mutation response.
    assert.equal(cache.get(ws1UserA), undefined);
    const fresh = await cache.getOrLoad(ws1UserA, async () => "post-mutation-v2");
    assert.equal(fresh, "post-mutation-v2");
    assert.equal(cache.get(ws1UserA), "post-mutation-v2");
  });

  test("enforces fail-closed cross-tenant isolation and rejects missing scope tokens", async () => {
    const clock = createFakeClock(0);
    const cache = new ScopedContextReadCache<{ tenant: string }>({ nowMs: clock.now });

    const rawTokenA = "frh_live_secret_token_alpha_12345";
    const rawTokenB = "frh_live_secret_token_beta_67890";
    const fpA = deriveCredentialFingerprint(rawTokenA);
    const fpB = deriveCredentialFingerprint(rawTokenB);

    // Same credential across different workspaces -> isolated
    cache.set({ workspaceScopeKey: "ws_one", credentialFingerprint: fpA }, { tenant: "one-a" });
    assert.equal(
      cache.get({ workspaceScopeKey: "ws_two", credentialFingerprint: fpA }),
      undefined,
    );

    // Same workspace across different credentials -> isolated
    assert.equal(
      cache.get({ workspaceScopeKey: "ws_one", credentialFingerprint: fpB }),
      undefined,
    );

    // Concurrent getOrLoad across different workspaces/credentials never coalesces across tenants
    let loads = 0;
    const [r1, r2, r3] = await Promise.all([
      cache.getOrLoad({ workspaceScopeKey: "ws_one", credentialFingerprint: fpB }, async () => {
        loads += 1;
        return { tenant: "one-b" };
      }),
      cache.getOrLoad({ workspaceScopeKey: "ws_two", credentialFingerprint: fpA }, async () => {
        loads += 1;
        return { tenant: "two-a" };
      }),
      cache.getOrLoad({ workspaceScopeKey: "ws:one", credentialFingerprint: "fp" }, async () => {
        loads += 1;
        return { tenant: "colon-1" };
      }),
    ]);
    assert.equal(loads, 3);
    assert.deepEqual(r1, { tenant: "one-b" });
    assert.deepEqual(r2, { tenant: "two-a" });
    assert.deepEqual(r3, { tenant: "colon-1" });
    assert.equal(
      cache.get({ workspaceScopeKey: "ws", credentialFingerprint: "one:fp" }),
      undefined,
    );

    // Fail-closed on empty/whitespace scope tokens
    assert.throws(
      () => cache.get({ workspaceScopeKey: "", credentialFingerprint: fpA }),
      /workspaceScopeKey/,
    );
    assert.throws(
      () => cache.set({ workspaceScopeKey: "ws_one", credentialFingerprint: "  " }, { tenant: "x" }),
      /credentialFingerprint/,
    );
    await assert.rejects(
      () => cache.getOrLoad({ workspaceScopeKey: " ", credentialFingerprint: fpA }, async () => ({ tenant: "x" })),
      /workspaceScopeKey/,
    );
    assert.throws(() => cache.invalidateWorkspace(""), /workspaceScopeKey/);

    // Ensure raw credential never appears in internal Map keys if inspected
    const internalEntries = (cache as unknown as { entries: Map<string, unknown> }).entries;
    for (const key of internalEntries.keys()) {
      assert.equal(key.includes(rawTokenA), false);
      assert.equal(key.includes(rawTokenB), false);
      assert.equal(key.includes(fpA), false);
      assert.equal(key.includes(fpB), false);
    }

    // clear() while getOrLoad is in-flight must NOT populate stale pre-clear data on settle
    let releaseClearedFlight!: () => void;
    const clearRacePromise = cache.getOrLoad(
      { workspaceScopeKey: "ws_clear_race", credentialFingerprint: fpA },
      () => new Promise<{ tenant: string }>((resolve) => {
        releaseClearedFlight = () => resolve({ tenant: "stale-pre-clear" });
      }),
    );
    cache.clear();
    releaseClearedFlight();
    const clearRaceResult = await clearRacePromise;
    assert.deepEqual(clearRaceResult, { tenant: "stale-pre-clear" });
    assert.equal(
      cache.get({ workspaceScopeKey: "ws_clear_race", credentialFingerprint: fpA }),
      undefined,
    );
  });
});
