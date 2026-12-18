import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FIRST_UTILITY_READ_ONLY_TOOL_PRIORITY,
  SUPPORTED_CLAUDE_WORKFLOW_LOCALES,
  diagnoseClaudeFirstConnection,
  normalizeClaudeWorkflowLocale,
  prepareRedactedProductFeedbackDraft,
  type ClaudeFirstConnectionProbe,
  type FirstConnectionState,
} from "../claude-workflows/onboarding-and-feedback.js";

const ALL_STATES: readonly FirstConnectionState[] = [
  "unauthenticated_oauth",
  "forbidden_scope_or_admission",
  "workspace_unselected",
  "empty_workspace_ready",
  "active_workspace_ready",
  "workspace_ready_count_unknown",
  "workspace_mismatch",
  "upstream_unavailable",
];

test("#352 classifies the first-connection states deterministically and distinguishes empty workspace from auth denials", () => {
  const unauth = diagnoseClaudeFirstConnection({
    oauthAuthenticated: false,
    httpStatus: 401,
    selectedWorkspaceId: null,
    exposedTools: [...FIRST_UTILITY_READ_ONLY_TOOL_PRIORITY],
    locale: "en",
  });
  assert.equal(unauth.state, "unauthenticated_oauth");
  assert.equal(unauth.readyForFirstCall, false);
  assert.equal(unauth.workspaceStatus, "unknown");
  assert.equal(unauth.recommendedFirstTool, null);

  const forbidden = diagnoseClaudeFirstConnection({
    oauthAuthenticated: true,
    httpStatus: 403,
    selectedWorkspaceId: "ws_123",
    exposedTools: [...FIRST_UTILITY_READ_ONLY_TOOL_PRIORITY],
    locale: "en",
  });
  assert.equal(forbidden.state, "forbidden_scope_or_admission");
  assert.equal(forbidden.readyForFirstCall, false);
  assert.equal(forbidden.workspaceStatus, "unknown");
  assert.equal(forbidden.recommendedFirstTool, null);

  const unselected = diagnoseClaudeFirstConnection({
    oauthAuthenticated: true,
    httpStatus: 200,
    selectedWorkspaceId: "   ",
    exposedTools: [...FIRST_UTILITY_READ_ONLY_TOOL_PRIORITY],
    locale: "en",
  });
  assert.equal(unselected.state, "workspace_unselected");
  assert.equal(unselected.readyForFirstCall, false);
  assert.equal(unselected.workspaceStatus, "unselected");
  assert.equal(unselected.recommendedFirstTool, null);

  const emptyReady = diagnoseClaudeFirstConnection({
    oauthAuthenticated: true,
    httpStatus: 200,
    selectedWorkspaceId: "ws_empty_01",
    exposedTools: ["get_business_context", "list_invoices"],
    invoiceCount: 0,
    locale: "es",
  });
  assert.equal(emptyReady.state, "empty_workspace_ready");
  assert.equal(emptyReady.readyForFirstCall, true);
  assert.equal(emptyReady.workspaceStatus, "empty");
  assert.equal(emptyReady.recommendedFirstTool, "get_business_context");

  const activeReady = diagnoseClaudeFirstConnection({
    oauthAuthenticated: true,
    httpStatus: 200,
    selectedWorkspaceId: "ws_active_01",
    exposedTools: ["list_invoices", "get_monthly_summary"],
    invoiceCount: 14,
    locale: "sv",
  });
  assert.equal(activeReady.state, "active_workspace_ready");
  assert.equal(activeReady.readyForFirstCall, true);
  assert.equal(activeReady.workspaceStatus, "active");
  assert.equal(activeReady.recommendedFirstTool, "get_monthly_summary");

  const upstream503 = diagnoseClaudeFirstConnection({
    oauthAuthenticated: false,
    httpStatus: 503,
    selectedWorkspaceId: null,
    exposedTools: [],
    locale: "en",
  });
  assert.equal(upstream503.state, "upstream_unavailable");
  assert.equal(upstream503.readyForFirstCall, false);
  assert.equal(upstream503.recommendedFirstTool, null);

  const upstream429 = diagnoseClaudeFirstConnection({
    oauthAuthenticated: true,
    httpStatus: 429,
    selectedWorkspaceId: "ws_active_01",
    exposedTools: ["get_business_context"],
  });
  assert.equal(upstream429.state, "upstream_unavailable");
  assert.equal(upstream429.recommendedFirstTool, null);
});

test("#352 never asks for or mentions pasting raw API keys in chat across all 17 locales and every state", () => {
  const probesForState: Record<FirstConnectionState, Parameters<typeof diagnoseClaudeFirstConnection>[0]> = {
    unauthenticated_oauth: { oauthAuthenticated: false, exposedTools: [] },
    forbidden_scope_or_admission: { oauthAuthenticated: true, httpStatus: 403, selectedWorkspaceId: "ws_1", exposedTools: [] },
    workspace_unselected: { oauthAuthenticated: true, selectedWorkspaceId: null, exposedTools: [] },
    empty_workspace_ready: { oauthAuthenticated: true, selectedWorkspaceId: "ws_1", invoiceCount: 0, exposedTools: ["get_business_context"] },
    active_workspace_ready: { oauthAuthenticated: true, selectedWorkspaceId: "ws_1", invoiceCount: 3, exposedTools: ["get_business_context"] },
    workspace_ready_count_unknown: { oauthAuthenticated: true, selectedWorkspaceId: "ws_1", exposedTools: ["get_business_context"] },
    workspace_mismatch: { oauthAuthenticated: true, selectedWorkspaceId: "ws_1", intendedWorkspaceId: "ws_2", exposedTools: ["get_business_context"] },
    upstream_unavailable: { oauthAuthenticated: true, httpStatus: 502, selectedWorkspaceId: "ws_1", exposedTools: [] },
  };

  for (const locale of SUPPORTED_CLAUDE_WORKFLOW_LOCALES) {
    for (const state of ALL_STATES) {
      const result = diagnoseClaudeFirstConnection({
        ...probesForState[state],
        locale,
      });
      assert.equal(result.state, state);
      assert.equal(result.locale, locale);
      assert.equal(result.asksForApiKeyInChat, false);
      assert.equal(result.authMethod, "oauth");
      assert.ok(result.summary.length > 10, `empty summary for ${locale}/${state}`);
      assert.ok(result.recoveryStep.length > 10, `empty recoveryStep for ${locale}/${state}`);
      const combined = `${result.summary} ${result.recoveryStep}`;
      assert.equal(/FRIHET_API_KEY|\bfri_|api[_ ]?key/iu.test(combined), false, `unexpected API key mention in ${locale}/${state}: ${combined}`);
    }
  }
});

test("#352 strictly checks exposedTools priority (get_business_context -> get_monthly_summary -> list_invoices -> review_today)", () => {
  const base = {
    oauthAuthenticated: true,
    httpStatus: 200,
    selectedWorkspaceId: "ws_1",
    invoiceCount: 5,
    locale: "en",
  };

  assert.equal(
    diagnoseClaudeFirstConnection({
      ...base,
      exposedTools: ["review_today", "list_invoices", "get_monthly_summary", "get_business_context"],
    }).recommendedFirstTool,
    "get_business_context",
  );

  assert.equal(
    diagnoseClaudeFirstConnection({
      ...base,
      exposedTools: ["review_today", "list_invoices", "get_monthly_summary"],
    }).recommendedFirstTool,
    "get_monthly_summary",
  );

  assert.equal(
    diagnoseClaudeFirstConnection({
      ...base,
      exposedTools: ["review_today", "list_invoices", "create_invoice"],
    }).recommendedFirstTool,
    "list_invoices",
  );

  assert.equal(
    diagnoseClaudeFirstConnection({
      ...base,
      exposedTools: ["review_today", "search_tools"],
    }).recommendedFirstTool,
    "review_today",
  );

  assert.equal(
    diagnoseClaudeFirstConnection({
      ...base,
      exposedTools: ["create_invoice", "send_invoice"],
    }).recommendedFirstTool,
    null,
  );
});

test("#352 supports all 17 Frihet locales, normalizes regional tags, and falls back to en for unknown locales", () => {
  assert.equal(SUPPORTED_CLAUDE_WORKFLOW_LOCALES.length, 17);
  assert.deepEqual(
    [...SUPPORTED_CLAUDE_WORKFLOW_LOCALES],
    ["es", "en", "sv", "de", "fr", "it", "pt", "nl", "pl", "da", "no", "fi", "cs", "ro", "hu", "el", "ca"],
  );
  assert.equal(normalizeClaudeWorkflowLocale("es-ES"), "es");
  assert.equal(normalizeClaudeWorkflowLocale("SV_SE"), "sv");
  assert.equal(normalizeClaudeWorkflowLocale("ca-ES"), "ca");
  assert.equal(normalizeClaudeWorkflowLocale("ja"), "en");
  assert.equal(normalizeClaudeWorkflowLocale(undefined), "en");

  const localizedSummaries = new Set(
    SUPPORTED_CLAUDE_WORKFLOW_LOCALES.map((locale) =>
      diagnoseClaudeFirstConnection({
        oauthAuthenticated: true,
        selectedWorkspaceId: "ws_1",
        invoiceCount: 0,
        exposedTools: ["get_business_context"],
        locale,
      }).summary,
    ),
  );
  assert.equal(localizedSummaries.size, 17);

  const fallback = diagnoseClaudeFirstConnection({
    oauthAuthenticated: false,
    exposedTools: [],
    locale: "ko-KR",
  });
  assert.equal(fallback.locale, "en");
});

test("#353 scrubs tokens, tax IDs, IBANs, cards, emails, phones, and amounts from free-text feedback fields", () => {
  const res = prepareRedactedProductFeedbackDraft({
    intendedAction: "List invoices for NIF 12345678Z and NIE X1234567L",
    affectedSurface: "claude_connector",
    errorCategory: "fiscal_mismatch",
    expectedBehavior: "Should accept EU VAT ESB12345678, DE123456789, SE556012345601 and NL123456789B01",
    actualBehavior:
      "Failed with Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig456 and key fri_testsecretvalue12345 / sk_live_9876543210; " +
      "total 1.234,56 €, $250.00, EUR 900 for IBAN ES91 2100 0418 4502 0005 1332 and card 4111 1111 1111 1111",
    reproducibleSteps: [
      "Contact owner@example.com or +34 612 345 678 before retrying CIF B12345678",
      "Check status on 2026-12-15 using list_invoices",
    ],
    correlationRef: "req_20261215_trace01",
  });

  assert.equal(res.draftOnly, true);
  assert.equal(res.autoSubmitted, false);
  assert.equal(res.requiresUserReviewBeforeShare, true);
  assert.equal(res.redactedByDefault, true);
  assert.equal(res.scrubbedFieldsCount, 4);
  assert.equal(res.structuredDraft.correlationRef, "req_20261215_trace01");

  const leakedPatterns = [
    "12345678Z",
    "X1234567L",
    "ESB12345678",
    "DE123456789",
    "SE556012345601",
    "NL123456789B01",
    "eyJhbGciOiJIUzI1NiJ9",
    "fri_testsecretvalue12345",
    "sk_live_9876543210",
    "1.234,56 €",
    "$250.00",
    "EUR 900",
    "ES91 2100 0418 4502 0005 1332",
    "4111 1111 1111 1111",
    "owner@example.com",
    "+34 612 345 678",
    "B12345678",
  ];

  const serialized = `${res.markdownPreview}\n${JSON.stringify(res.structuredDraft)}`;
  for (const sensitive of leakedPatterns) {
    assert.equal(serialized.includes(sensitive), false, `sensitive value leaked: ${sensitive}`);
  }
  // Safe technical diagnostics stay intact.
  assert.equal(serialized.includes("2026-12-15"), true);
  assert.equal(serialized.includes("list_invoices"), true);
  assert.equal(serialized.includes("req_20261215_trace01"), true);
});

test("#353 runs redactPolicyOutput plus text scrubbing on rawContextPayload without mutating input", () => {
  const rawContextPayload = {
    httpStatus: 422,
    toolName: "create_invoice",
    clientTaxId: "B87654321",
    iban: "ES9121000418450200051332",
    apiKey: "fri_abcdefghijklmnopqrstuvwxyz123456",
    email: "finance@acme.example",
    amount: 1250.5,
    total: 1513.11,
    clientName: "Acme Iberia SL",
    nested: {
      message: "Rejected payment of 1.234,56 € for B87654321 and account ES9121000418450200051332 with Basic dXNlcjpwYXNz==",
      token: "oauth_secret_value_998877",
    },
  };
  const snapshot = structuredClone(rawContextPayload);

  const res = prepareRedactedProductFeedbackDraft({
    intendedAction: "Create draft invoice",
    affectedSurface: "claude_plugin",
    errorCategory: "validation_conflict",
    expectedBehavior: "Draft invoice should be created",
    actualBehavior: "Returned 422 validation error",
    rawContextPayload,
  });

  // Input must remain completely untouched.
  assert.deepEqual(rawContextPayload, snapshot);

  const summary = res.structuredDraft.contextSummary!;
  assert.equal(summary.httpStatus, 422);
  assert.equal(summary.toolName, "create_invoice");
  assert.equal("clientTaxId" in summary, false);
  assert.equal("apiKey" in summary, false);
  assert.equal("email" in summary, false);
  assert.equal("amount" in summary, false);
  assert.equal("total" in summary, false);
  assert.equal("clientName" in summary, false);
  assert.equal(summary.iban, "****1332");

  const nested = summary.nested as Record<string, unknown>;
  assert.equal("token" in nested, false);
  assert.equal(String(nested.message).includes("1.234,56 €"), false);
  assert.equal(String(nested.message).includes("B87654321"), false);
  assert.equal(String(nested.message).includes("ES9121000418450200051332"), false);
  assert.equal(String(nested.message).includes("=="), false);
  assert.equal(res.markdownPreview.includes("B87654321"), false);
  assert.equal(res.markdownPreview.includes("fri_abcdefghijklmnopqrstuvwxyz123456"), false);
  assert.equal(res.markdownPreview.includes("1250.5"), false);
  assert.equal(res.markdownPreview.includes("1513.11"), false);
  assert.equal(res.markdownPreview.includes("Acme Iberia SL"), false);
  assert.ok(res.scrubbedFieldsCount >= 5);
});

test("#353 keeps scrubbedFieldsCount at zero on clean diagnostic input and preserves draft-only invariants", () => {
  const clean = prepareRedactedProductFeedbackDraft({
    intendedAction: "Check monthly summary via MCP",
    affectedSurface: "mcp_remote",
    errorCategory: "timeout_upstream",
    expectedBehavior: "Summary returns HTTP 200 within 2s",
    actualBehavior: "Request timed out with HTTP 504 after 10s",
    reproducibleSteps: ["Call get_monthly_summary for 2026-12"],
    correlationRef: "corr-2026-12-timeout",
    rawContextPayload: {
      httpStatus: 504,
      toolName: "get_monthly_summary",
      period: "2026-12",
    },
  });

  assert.equal(clean.draftOnly, true);
  assert.equal(clean.autoSubmitted, false);
  assert.equal(clean.requiresUserReviewBeforeShare, true);
  assert.equal(clean.redactedByDefault, true);
  assert.equal(clean.scrubbedFieldsCount, 0);
  assert.equal(clean.structuredDraft.affectedSurface, "mcp_remote");
  assert.equal(clean.structuredDraft.errorCategory, "timeout_upstream");
  assert.match(clean.markdownPreview, /Draft only: not submitted automatically/);
});

// ---------------------------------------------------------------------------
// #352 first-connection states: unknown is not active, outage without status,
// wrong workspace, documented merges, no write suggestion or credential request.
// ---------------------------------------------------------------------------

const READ_TOOLS = [...FIRST_UTILITY_READ_ONLY_TOOL_PRIORITY];
const connected = {
  oauthAuthenticated: true,
  httpStatus: 200,
  selectedWorkspaceId: "ws_syn_1",
  exposedTools: READ_TOOLS,
} satisfies ClaudeFirstConnectionProbe;

test("#352 an unknown, invalid or missing invoiceCount is unknown, never active or empty", () => {
  const unknownCounts: Array<number | undefined> = [
    undefined,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -1,
    2.5,
    "7" as unknown as number,
    null as unknown as number,
  ];
  for (const invoiceCount of unknownCounts) {
    const d = diagnoseClaudeFirstConnection({ ...connected, invoiceCount, locale: "en" });
    assert.equal(d.state, "workspace_ready_count_unknown", String(invoiceCount));
    assert.equal(d.workspaceStatus, "unknown", String(invoiceCount));
    assert.notEqual(d.workspaceStatus, "active");
    assert.notEqual(d.workspaceStatus, "empty");
    // Safe next step: a read-only first call is still offered.
    assert.equal(d.readyForFirstCall, true);
    assert.equal(d.recommendedFirstTool, "get_business_context");
  }
  assert.equal(diagnoseClaudeFirstConnection({ ...connected, invoiceCount: 0 }).state, "empty_workspace_ready");
  assert.equal(diagnoseClaudeFirstConnection({ ...connected, invoiceCount: 1 }).state, "active_workspace_ready");
});

test("#352 a transport failure without HTTP status is a temporary outage, whatever else is claimed", () => {
  for (const transportFailure of ["network_error", "timeout"] as const) {
    for (const oauthAuthenticated of [true, false]) {
      const d = diagnoseClaudeFirstConnection({
        oauthAuthenticated,
        transportFailure,
        selectedWorkspaceId: "ws_syn_1",
        invoiceCount: 5,
        exposedTools: READ_TOOLS,
        locale: "es",
      });
      assert.equal(d.state, "upstream_unavailable");
      assert.equal(d.readyForFirstCall, false);
      assert.equal(d.recommendedFirstTool, null);
    }
  }
  // No status and no transport signal is NOT an outage: an unauthenticated probe stays unauthenticated.
  assert.equal(
    diagnoseClaudeFirstConnection({ oauthAuthenticated: false, exposedTools: [] }).state,
    "unauthenticated_oauth",
  );
});

test("#352 wrong workspace yields a safe next step and never prints an identifier", () => {
  const selected = "ws_syn_SELECTED_91";
  const intended = "ws_syn_INTENDED_17";
  for (const locale of SUPPORTED_CLAUDE_WORKFLOW_LOCALES) {
    const d = diagnoseClaudeFirstConnection({
      ...connected,
      selectedWorkspaceId: selected,
      intendedWorkspaceId: intended,
      invoiceCount: 4,
      locale,
    });
    assert.equal(d.state, "workspace_mismatch");
    assert.equal(d.workspaceStatus, "mismatch");
    assert.equal(d.readyForFirstCall, false);
    assert.equal(d.recommendedFirstTool, null);
    assert.deepEqual(d.availableCandidateTools, []);
    assert.equal(JSON.stringify(d).includes("SELECTED"), false);
    assert.equal(JSON.stringify(d).includes("INTENDED"), false);
    assert.equal(JSON.stringify(d).includes("ws_syn"), false);
  }
  // Same workspace, or no stated intent (absent, null, blank), is not a mismatch.
  for (const intendedWorkspaceId of [selected, ` ${selected} `, undefined, null, "   "]) {
    const d = diagnoseClaudeFirstConnection({
      ...connected,
      selectedWorkspaceId: selected,
      intendedWorkspaceId,
      invoiceCount: 4,
    });
    assert.equal(d.state, "active_workspace_ready", String(intendedWorkspaceId));
  }
  // Auth, denial and outage outrank a workspace mismatch.
  assert.equal(
    diagnoseClaudeFirstConnection({ ...connected, httpStatus: 403, intendedWorkspaceId: intended }).state,
    "forbidden_scope_or_admission",
  );
  assert.equal(
    diagnoseClaudeFirstConnection({ ...connected, httpStatus: 503, intendedWorkspaceId: intended }).state,
    "upstream_unavailable",
  );
  // No selection at all stays "unselected", even if an intent was stated.
  assert.equal(
    diagnoseClaudeFirstConnection({ ...connected, selectedWorkspaceId: null, intendedWorkspaceId: intended }).state,
    "workspace_unselected",
  );
});

test("#352 documents the merges the backend does not let us split (no invented discriminator)", () => {
  // Missing connection vs expired session: the 401 the server returns is identical
  // (`error="invalid_token"`, "Missing or invalid access token"), so one state.
  const never = diagnoseClaudeFirstConnection({ oauthAuthenticated: false, exposedTools: [] });
  const expired = diagnoseClaudeFirstConnection({ oauthAuthenticated: true, httpStatus: 401, exposedTools: [] });
  assert.equal(never.state, "unauthenticated_oauth");
  assert.equal(expired.state, "unauthenticated_oauth");

  // Unverified account vs denied feature: both surface as a bare 403 (the OAuth
  // callback body is prose, tool 403s are logged as a code-less "forbidden"), so one state.
  const bare403 = diagnoseClaudeFirstConnection({ ...connected, httpStatus: 403 });
  assert.equal(bare403.state, "forbidden_scope_or_admission");
});

test("#352 no state in any locale names a write tool or asks for a credential; states without ES/EN copy fall back to English", () => {
  const probes: ClaudeFirstConnectionProbe[] = [
    { oauthAuthenticated: false, exposedTools: READ_TOOLS },
    { ...connected, httpStatus: 403 },
    { ...connected, selectedWorkspaceId: null },
    { ...connected, invoiceCount: 0 },
    { ...connected, invoiceCount: 9 },
    { ...connected, invoiceCount: undefined },
    { ...connected, intendedWorkspaceId: "ws_other" },
    { ...connected, httpStatus: 503 },
    { ...connected, transportFailure: "timeout" },
  ];
  const credentialAsk = /api[_ ]?key|FRIHET_API_KEY|\bfri_|password|contrase|token|secret|bearer/iu;
  const writeTools = /\b(create|update|delete|send|issue|void|cancel|pay)_[a-z_]+/iu;
  const seen = new Set<FirstConnectionState>();
  for (const probe of probes) {
    for (const locale of SUPPORTED_CLAUDE_WORKFLOW_LOCALES) {
      const d = diagnoseClaudeFirstConnection({ ...probe, locale });
      seen.add(d.state);
      const text = `${d.summary} ${d.recoveryStep}`;
      assert.equal(credentialAsk.test(text), false, `${locale}/${d.state}: ${text}`);
      assert.equal(writeTools.test(text), false, `${locale}/${d.state}: ${text}`);
      assert.equal(d.asksForApiKeyInChat, false);
      for (const tool of d.availableCandidateTools) {
        assert.ok((FIRST_UTILITY_READ_ONLY_TOOL_PRIORITY as readonly string[]).includes(tool));
      }
    }
  }
  assert.deepEqual([...seen].sort(), [...ALL_STATES].sort());

  const extended = [
    { ...connected, invoiceCount: undefined },
    { ...connected, intendedWorkspaceId: "ws_other" },
  ];
  for (const probe of extended) {
    const en = diagnoseClaudeFirstConnection({ ...probe, locale: "en" });
    const es = diagnoseClaudeFirstConnection({ ...probe, locale: "es" });
    assert.notEqual(es.summary, en.summary);
    assert.notEqual(es.recoveryStep, en.recoveryStep);
    for (const locale of SUPPORTED_CLAUDE_WORKFLOW_LOCALES.filter((l) => l !== "es")) {
      const d = diagnoseClaudeFirstConnection({ ...probe, locale });
      assert.equal(d.summary, en.summary, `fallback ${locale}`);
      assert.equal(d.recoveryStep, en.recoveryStep, `fallback ${locale}`);
    }
  }
});
