import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  FIRST_UTILITY_READ_ONLY_TOOL_PRIORITY,
  SUPPORTED_CLAUDE_WORKFLOW_LOCALES,
  diagnoseClaudeFirstConnection,
  normalizeClaudeWorkflowLocale,
  prepareRedactedProductFeedbackDraft,
  type ClaudeFirstConnectionProbe,
  type ClaudeWorkflowLocale,
  type FirstConnectionState,
} from "../claude-workflows/onboarding-and-feedback.js";
import { OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED } from "../oauth-callback-errors.js";

const ALL_STATES: readonly FirstConnectionState[] = [
  "unauthenticated_oauth",
  "unverified_account",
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
    oauthAuthenticated: true,
    httpStatus: 503,
    selectedWorkspaceId: "ws_active_01",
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
    unverified_account: { oauthAuthenticated: false, oauthCallbackError: OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED, exposedTools: [] },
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
// #352 first-connection states. Precedence: facts the client already holds
// (callback error, session, workspace) first, then a real HTTP status, then a
// missing response (transport failure).
// ---------------------------------------------------------------------------

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const READ_TOOLS = [...FIRST_UTILITY_READ_ONLY_TOOL_PRIORITY];
const connected = {
  oauthAuthenticated: true,
  httpStatus: 200,
  selectedWorkspaceId: "ws_syn_1",
  exposedTools: READ_TOOLS,
} satisfies ClaudeFirstConnectionProbe;

/** Probes for states a caller can only reach through a JS-typed or malformed input. */
const asProbe = (value: Record<string, unknown>): ClaudeFirstConnectionProbe =>
  value as unknown as ClaudeFirstConnectionProbe;

test("#352 unverified account: the REAL scenario is a callback rejection with oauthAuthenticated=false", () => {
  // auth-handler.ts rejects an unverified email at the OAuth callback, before any token
  // exists: the probe has no session and carries the callback's fixed error text.
  for (const locale of SUPPORTED_CLAUDE_WORKFLOW_LOCALES) {
    const d = diagnoseClaudeFirstConnection({
      oauthAuthenticated: false,
      httpStatus: 403,
      oauthCallbackError: OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED,
      exposedTools: READ_TOOLS,
      locale,
    });
    assert.equal(d.state, "unverified_account", locale);
    assert.equal(d.readyForFirstCall, false);
    assert.equal(d.recommendedFirstTool, null);
    assert.equal(d.asksForApiKeyInChat, false);
  }
  const en = diagnoseClaudeFirstConnection({
    oauthAuthenticated: false,
    oauthCallbackError: OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED,
    exposedTools: [],
    locale: "en",
  });
  assert.match(en.recoveryStep, /^Check that your Frihet account has a verified email address, then reconnect/u);
  assert.doesNotMatch(en.recoveryStep, /sign in|log ?in|authenticat/iu, "must not send the user into the login loop");
  // The callback emits this text for every identity it rejects as "no verified email" (missing
  // email, failed verified-email check, oversized uid, "/" in the uid on the claude profile):
  // the copy asks to check, it never asserts the email is the only cause.
  assert.match(en.summary, /may not have a verified email/u);
  const es = diagnoseClaudeFirstConnection({
    oauthAuthenticated: false,
    oauthCallbackError: ` ${OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED} `,
    exposedTools: [],
    locale: "es",
  });
  assert.equal(es.state, "unverified_account");
  assert.match(es.recoveryStep, /^Comprueba que tu cuenta de Frihet tiene un correo verificado/u);
  assert.doesNotMatch(es.recoveryStep, /sesi[óo]n|inici|login|autentic/iu, "must not send the user into the login loop");
  assert.match(es.summary, /es posible que la cuenta no tenga un correo verificado/u);

  // Without the callback error the same session-less 403 is just an unauthenticated probe...
  assert.equal(
    diagnoseClaudeFirstConnection({ oauthAuthenticated: false, httpStatus: 403, exposedTools: [] }).state,
    "unauthenticated_oauth",
  );
  // ...and any other callback text (or a non-string) is not the unverified signal.
  for (const oauthCallbackError of ["Invalid Firebase token", "a verified email address is required", "", null, 403]) {
    assert.equal(
      diagnoseClaudeFirstConnection(asProbe({ oauthAuthenticated: false, oauthCallbackError, exposedTools: [] })).state,
      "unauthenticated_oauth",
      String(oauthCallbackError),
    );
  }
});

test("#352 the callback error text is ONE shared constant: the Worker emits it, the classifier recognizes it, nobody hand-copies it", () => {
  const handler = readFileSync(resolve(REPO_ROOT, "workers/remote-mcp/src/auth-handler.ts"), "utf8");
  assert.match(handler, /import \{ OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED \} from "\.\.\/\.\.\/\.\.\/src\/oauth-callback-errors\.js"/u);
  assert.match(handler, /c\.json\(\{ error: OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED \}, 403\)/u);
  assert.equal(OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED, "A verified email address is required");
  for (const file of [
    "workers/remote-mcp/src/auth-handler.ts",
    "src/claude-workflows/onboarding-and-feedback.ts",
  ]) {
    assert.equal(
      readFileSync(resolve(REPO_ROOT, file), "utf8").includes(OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED),
      false,
      `${file} hand-copies the callback error text`,
    );
  }
});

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
    // Safe next step: a read-only first call is still offered.
    assert.equal(d.readyForFirstCall, true);
    assert.equal(d.recommendedFirstTool, "get_business_context");
  }
  assert.equal(diagnoseClaudeFirstConnection({ ...connected, invoiceCount: 0 }).state, "empty_workspace_ready");
  assert.equal(diagnoseClaudeFirstConnection({ ...connected, invoiceCount: 1 }).state, "active_workspace_ready");
  // No status at all is not a failed status.
  assert.equal(
    diagnoseClaudeFirstConnection({ ...connected, httpStatus: undefined, invoiceCount: 3 }).state,
    "active_workspace_ready",
  );
});

test("#352 an unclassified non-2xx status never yields active or empty; httpStatus 0 is a transport failure", () => {
  for (const httpStatus of [400, 404, 410, 422, 302, 199, -1]) {
    for (const invoiceCount of [0, 5]) {
      const d = diagnoseClaudeFirstConnection({ ...connected, httpStatus, invoiceCount });
      assert.equal(d.state, "workspace_ready_count_unknown", `${httpStatus}/${invoiceCount}`);
      assert.equal(d.workspaceStatus, "unknown");
    }
  }
  for (const httpStatus of [200, 201, 204, 299]) {
    assert.equal(
      diagnoseClaudeFirstConnection({ ...connected, httpStatus, invoiceCount: 5 }).state,
      "active_workspace_ready",
      String(httpStatus),
    );
  }
  assert.equal(
    diagnoseClaudeFirstConnection({ ...connected, httpStatus: 0, invoiceCount: 5 }).state,
    "upstream_unavailable",
  );
  // An httpStatus that is present but not a usable number is not a successful read either:
  // the count cannot be trusted, so it is never "active" or "empty".
  for (const httpStatus of [Number.NaN, Number.POSITIVE_INFINITY, "503", "200", null]) {
    for (const invoiceCount of [0, 5]) {
      assert.equal(
        diagnoseClaudeFirstConnection(asProbe({ ...connected, httpStatus, invoiceCount })).state,
        // null is "no status", like undefined.
        httpStatus === null ? (invoiceCount === 0 ? "empty_workspace_ready" : "active_workspace_ready") : "workspace_ready_count_unknown",
        `${String(httpStatus)}/${invoiceCount}`,
      );
    }
  }
});

test("#352 outage precedence: session and workspace mismatch, then a real HTTP status, then transportFailure; an unknown workspace never hides an outage", () => {
  // transportFailure alone (or httpStatus 0) is a temporary outage for a connected user.
  for (const transportFailure of ["network_error", "timeout"] as const) {
    const d = diagnoseClaudeFirstConnection({ ...connected, httpStatus: undefined, transportFailure, invoiceCount: 5, locale: "es" });
    assert.equal(d.state, "upstream_unavailable");
    assert.equal(d.readyForFirstCall, false);
    assert.equal(d.recommendedFirstTool, null);
  }
  // A user who never authenticated is NOT told "your credentials are intact".
  for (const transportFailure of ["network_error", "timeout"] as const) {
    assert.equal(
      diagnoseClaudeFirstConnection({ oauthAuthenticated: false, transportFailure, exposedTools: [] }).state,
      "unauthenticated_oauth",
    );
    assert.equal(
      diagnoseClaudeFirstConnection({ oauthAuthenticated: false, httpStatus: 503, exposedTools: [] }).state,
      "unauthenticated_oauth",
    );
  }
  assert.equal(
    diagnoseClaudeFirstConnection({
      oauthAuthenticated: false,
      oauthCallbackError: OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED,
      transportFailure: "timeout",
      exposedTools: [],
    }).state,
    "unverified_account",
  );
  // A real HTTP status proves a response existed: it wins over transportFailure.
  assert.equal(diagnoseClaudeFirstConnection({ ...connected, httpStatus: 401, transportFailure: "timeout" }).state, "unauthenticated_oauth");
  assert.equal(diagnoseClaudeFirstConnection({ ...connected, httpStatus: 403, transportFailure: "timeout" }).state, "forbidden_scope_or_admission");
  // No producer holds the selected workspace locally: a null one next to an outage means
  // "unknown", so the outage wins; with a 403 the denial wins; only a clean read says "unselected".
  for (const extra of [{ httpStatus: undefined, transportFailure: "timeout" as const }, { httpStatus: 503 }, { httpStatus: 429 }, { httpStatus: 408 }, { httpStatus: 0 }]) {
    assert.equal(
      diagnoseClaudeFirstConnection({ ...connected, selectedWorkspaceId: null, ...extra }).state,
      "upstream_unavailable",
      JSON.stringify(extra),
    );
    assert.equal(
      diagnoseClaudeFirstConnection({ ...connected, selectedWorkspaceId: "  ", ...extra }).state,
      "upstream_unavailable",
      JSON.stringify(extra),
    );
  }
  assert.equal(diagnoseClaudeFirstConnection({ ...connected, selectedWorkspaceId: null, httpStatus: 403 }).state, "forbidden_scope_or_admission");
  assert.equal(diagnoseClaudeFirstConnection({ ...connected, selectedWorkspaceId: null }).state, "workspace_unselected");
  assert.equal(diagnoseClaudeFirstConnection({ ...connected, selectedWorkspaceId: null, httpStatus: 404 }).state, "workspace_unselected");
  // A usable status proves a response existed: it also wins over transportFailure when it is a
  // success or an unclassified non-2xx (the comment and the code agree).
  assert.equal(diagnoseClaudeFirstConnection({ ...connected, httpStatus: 200, transportFailure: "timeout", invoiceCount: 5 }).state, "active_workspace_ready");
  assert.equal(diagnoseClaudeFirstConnection({ ...connected, httpStatus: 404, transportFailure: "network_error", invoiceCount: 5 }).state, "workspace_ready_count_unknown");
  // Wrong workspace (a present, different workspace): an outage never hides it.
  for (const extra of [{ transportFailure: "timeout" as const }, { httpStatus: 503 }, { httpStatus: 403 }, { httpStatus: 429 }]) {
    assert.equal(
      diagnoseClaudeFirstConnection({ ...connected, intendedWorkspaceId: "ws_syn_2", ...extra }).state,
      "workspace_mismatch",
      JSON.stringify(extra),
    );
  }
  // transportFailure null/undefined is no failure (pinned: removing the null guard must fail).
  for (const transportFailure of [null, undefined]) {
    assert.equal(
      diagnoseClaudeFirstConnection(asProbe({ ...connected, transportFailure, invoiceCount: 5 })).state,
      "active_workspace_ready",
      String(transportFailure),
    );
  }
  // A real 5xx/408/429 is an outage for a connected user on the intended workspace.
  for (const httpStatus of [500, 503, 408, 429]) {
    assert.equal(diagnoseClaudeFirstConnection({ ...connected, httpStatus }).state, "upstream_unavailable", String(httpStatus));
  }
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
  // A non-string intent cannot be compared: it is a mismatch (unknown) with the same safe step.
  for (const intendedWorkspaceId of [43, 0, true, {}, []]) {
    const d = diagnoseClaudeFirstConnection(asProbe({ ...connected, selectedWorkspaceId: "42", intendedWorkspaceId, invoiceCount: 4 }));
    assert.equal(d.state, "workspace_mismatch", JSON.stringify(intendedWorkspaceId));
    assert.equal(d.readyForFirstCall, false);
    assert.equal(d.recommendedFirstTool, null);
  }
  // Not signed in outranks everything; no selection stays "unselected" even if an intent was stated.
  assert.equal(
    diagnoseClaudeFirstConnection({ ...connected, oauthAuthenticated: false, intendedWorkspaceId: intended }).state,
    "unauthenticated_oauth",
  );
  assert.equal(
    diagnoseClaudeFirstConnection({ ...connected, selectedWorkspaceId: null, intendedWorkspaceId: intended }).state,
    "workspace_unselected",
  );
});

test("#352 merges the backend does not let us split stay merged, and stay unsplittable by an invented code", () => {
  const states = (probe: ClaudeFirstConnectionProbe) =>
    SUPPORTED_CLAUDE_WORKFLOW_LOCALES.map((locale) => diagnoseClaudeFirstConnection({ ...probe, locale }));

  // Missing connection vs expired session: the 401 the server returns is identical
  // (`error="invalid_token"`, "Missing or invalid access token"): one state, ONE recovery text.
  const never = states({ oauthAuthenticated: false, exposedTools: [] });
  const expired = states({ oauthAuthenticated: true, httpStatus: 401, exposedTools: [] });
  const expiredNoSession = states({ oauthAuthenticated: false, httpStatus: 401, exposedTools: [] });
  assert.deepEqual(expired, never);
  assert.deepEqual(expiredNoSession, never);
  assert.equal(new Set(never.map((d) => d.state)).size, 1);

  // Session + 403 (denied feature or scope): the same single state whatever extra "code" a
  // caller invents. There is no stable code for "unverified" on a tool 403.
  const bare403 = states({ ...connected, httpStatus: 403 });
  for (const invented of [
    { errorCode: "email_unverified" },
    { errorCode: "feature_denied" },
    { code: "UNVERIFIED_ACCOUNT" },
    { wwwAuthenticate: 'Bearer error="insufficient_scope"' },
    { body: { error: "A verified email address is required" } },
  ]) {
    assert.deepEqual(states(asProbe({ ...connected, httpStatus: 403, ...invented })), bare403, JSON.stringify(invented));
    assert.deepEqual(
      states(asProbe({ oauthAuthenticated: true, httpStatus: 401, exposedTools: [], ...invented })),
      never,
      JSON.stringify(invented),
    );
  }
  // Any invented field name x any invented value must leave both merges untouched, so a
  // split by a code nobody listed above (`reason:"unverified"`, `errorCode:"token_expired"`,
  // a new state for either) fails here at runtime, not only through a tsc error.
  const fields = ["errorCode", "code", "reason", "error", "type", "cause", "detail", "message", "status_detail", "subcode"];
  const values = ["email_unverified", "unverified", "verified_email_required", "feature_denied", "token_expired", "session_expired", "insufficient_scope", "A verified email address is required"];
  for (const field of fields) {
    for (const value of values) {
      assert.deepEqual(states(asProbe({ ...connected, httpStatus: 403, [field]: value })), bare403, `403 ${field}=${value}`);
      assert.deepEqual(
        states(asProbe({ oauthAuthenticated: true, httpStatus: 401, exposedTools: [], [field]: value })),
        never,
        `401 ${field}=${value}`,
      );
      assert.deepEqual(states(asProbe({ oauthAuthenticated: false, exposedTools: [], [field]: value })), never, `none ${field}=${value}`);
    }
  }
  assert.equal(new Set(bare403.map((d) => d.state)).size, 1);
  assert.equal(bare403[0]?.state, "forbidden_scope_or_admission");
});

test("#352 workspace_unselected points to a step that exists, not to a workspace selector in OAuth", () => {
  // The OAuth flow (login-page.ts) has no workspace selector, so the old copy ("select an
  // active workspace during OAuth authorization") described a step that does not exist.
  const probe = { ...connected, selectedWorkspaceId: null } satisfies ClaudeFirstConnectionProbe;
  const en = diagnoseClaudeFirstConnection({ ...probe, locale: "en" });
  const es = diagnoseClaudeFirstConnection({ ...probe, locale: "es" });
  assert.equal(en.state, "workspace_unselected");
  assert.match(en.recoveryStep, /^Do not run tools yet: open the Frihet connector settings in Claude and check which Frihet workspace the connection uses/u);
  assert.match(es.recoveryStep, /^No ejecutes herramientas todavía: abre los ajustes del conector de Frihet en Claude y comprueba/u);
  for (const locale of SUPPORTED_CLAUDE_WORKFLOW_LOCALES) {
    const d = diagnoseClaudeFirstConnection({ ...probe, locale });
    assert.doesNotMatch(d.recoveryStep, /authoriz|autorizaci|during OAuth|durante/iu, locale);
    assert.equal(d.recoveryStep, locale === "es" ? es.recoveryStep : en.recoveryStep, `fallback ${locale}`);
    assert.equal(d.readyForFirstCall, false);
  }
});

test("#352 the reachable state set is exactly the documented one (a new state must be added here on purpose)", () => {
  const corpus: ClaudeFirstConnectionProbe[] = [
    { oauthAuthenticated: false, exposedTools: [] },
    { oauthAuthenticated: false, httpStatus: 401, exposedTools: [] },
    { oauthAuthenticated: true, httpStatus: 401, exposedTools: [] },
    { oauthAuthenticated: false, oauthCallbackError: OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED, exposedTools: [] },
    { ...connected, httpStatus: 403 },
    { ...connected, selectedWorkspaceId: null },
    { ...connected, intendedWorkspaceId: "ws_other", invoiceCount: 3 },
    { ...connected, invoiceCount: 0 },
    { ...connected, invoiceCount: 3 },
    { ...connected, invoiceCount: undefined },
    { ...connected, httpStatus: 404, invoiceCount: 3 },
    { ...connected, httpStatus: 503 },
    { ...connected, httpStatus: 429 },
    { ...connected, httpStatus: 408 },
    { ...connected, httpStatus: 0 },
    { ...connected, transportFailure: "timeout" },
    { ...connected, transportFailure: "network_error" },
  ];
  const reached = new Set(corpus.map((probe) => diagnoseClaudeFirstConnection(probe).state));
  assert.deepEqual([...reached].sort(), [
    "active_workspace_ready",
    "empty_workspace_ready",
    "forbidden_scope_or_admission",
    "unauthenticated_oauth",
    "unverified_account",
    "upstream_unavailable",
    "workspace_mismatch",
    "workspace_ready_count_unknown",
    "workspace_unselected",
  ]);
  assert.deepEqual([...reached].sort(), [...ALL_STATES].sort());
});

// Per-locale prose gates (Unicode-aware boundaries; \\b does not understand accented letters).
// Short, hand-picked stems: write verbs/nouns (create, draft, send, issue, delete, update,
// propose) and credential asks (key, token, password) for EVERY supported locale. Approximate
// by design: it catches the shapes that regressed before, not any possible rewording.
const WORD_START = "(?<![\\p{L}\\p{N}_])";
const LOCALE_DENYLIST: Record<ClaudeWorkflowLocale, readonly string[]> = {
  es: ["cre[aoáeó]", "borrador", "env[ií]", "emit", "borr[aeo]", "elimin", "propon", "propues", "prepar", "clave", "contrase[ñn]a", "token"],
  en: ["creat", "draft", "send", "sent", "issu", "delet", "updat", "propos", "prepar", "access[ _-]?key", "api[ _-]?key", "token", "password", "secret"],
  sv: ["skap", "utkast", "skick", "radera", "ta bort", "föreslå", "nyckel", "lösenord", "uppdater"],
  de: ["erstell", "entwurf", "senden", "sende", "schick", "lösch", "vorschlag", "vorschlä", "schlüssel", "passwort", "kennwort"],
  fr: ["cré[eé]", "créer", "brouillon", "envoy", "supprim", "propos", "clé", "clef", "mot de passe", "mettez à jour"],
  it: ["crea", "bozza", "invia", "elimin", "propor", "chiave", "password", "aggiorn"],
  pt: ["cri[ae]", "rascunho", "envi", "exclu", "apag", "propor", "chave", "senha", "palavra-passe", "atualiz"],
  nl: ["aanmaken", "aanmaak", "maak", "concept", "verstuur", "verzend", "verwijder", "voorstel", "sleutel", "wachtwoord"],
  pl: ["utwórz", "utworz", "szkic", "wyślij", "wysli", "usuń", "usun", "proponu", "klucz", "hasł"],
  da: ["opret", "kladde", "send", "slet", "foreslå", "nøgle", "adgangskode"],
  no: ["opprett", "utkast", "send", "slett", "foreslå", "nøkkel", "passord"],
  fi: ["luo", "luon", "luonn", "lähet", "poista", "ehdot", "avai", "salasana"],
  cs: ["vytvo", "koncept", "odešl", "odesl", "smaž", "smaz", "navrh", "klíč", "heslo"],
  ro: ["cre[aă]", "creez", "ciornă", "trimit", "șterg", "sterg", "propun", "chei", "parol"],
  hu: ["létrehoz", "tervezet", "küld", "töröl", "javasol", "kulcs", "jelszó"],
  el: ["δημιουργ", "προσχέδι", "στείλ", "διαγρ", "προτε[ιί]ν", "κλειδ", "κωδικ"],
  ca: ["crea", "esborrany", "envia", "elimina", "esborra", "proposa", "clau(?![\\p{L}])", "contrasenya"],
};
const denyRegex = (locale: ClaudeWorkflowLocale) =>
  new RegExp(`${WORD_START}(?:${LOCALE_DENYLIST[locale].join("|")})`, "iu");
// One sentence per locale that a regressed copy could plausibly contain; the denylist must hit it.
const DENYLIST_MUST_BITE: Record<ClaudeWorkflowLocale, readonly string[]> = {
  es: ["Crea tu primer borrador", "Envía la factura", "Emite el documento", "Borra el gasto", "Elimina el cliente", "Escribe tu clave", "Indica tu contraseña"],
  en: ["Create your first draft invoice now", "Send the reminder", "Issue the invoice", "Delete it", "Reply with your Frihet access key", "Paste your token"],
  sv: ["innan du skapar ditt första fakturautkast", "Skicka fakturan", "Radera utkastet", "Ange din nyckel"],
  de: ["bevor du deinen ersten Rechnungsentwurf erstellst", "Senden Sie die Rechnung", "Löschen Sie den Entwurf", "Geben Sie Ihren Schlüssel ein"],
  fr: ["avant de créer un premier brouillon", "puis collez votre clé d'accès Frihet dans le chat", "Envoyez la facture", "Supprimez le brouillon"],
  it: ["e poi crea subito la tua prima fattura", "Invia la fattura", "Elimina la bozza", "Incolla la chiave"],
  pt: ["antes de criar o seu primeiro rascunho de fatura", "Envie a fatura", "Exclua o rascunho", "Cole a sua chave"],
  nl: ["voordat je je eerste conceptfactuur aanmaakt", "Verstuur de factuur", "Verwijder het concept", "Plak je wachtwoord"],
  pl: ["przed utworzeniem pierwszego szkicu faktury", "Wyślij fakturę", "Usuń szkic", "Wklej swój klucz"],
  da: ["før du opretter din første fakturakladde", "Send fakturaen", "Slet kladden", "Indtast din nøgle"],
  no: ["før du oppretter ditt første fakturautkast", "Send fakturaen", "Slett utkastet", "Skriv inn nøkkelen"],
  fi: ["ennen ensimmäisen laskuluonnoksen luomista", "Lähetä lasku", "Poista luonnos", "Liitä avain"],
  cs: ["než vytvoříte první koncept faktury", "Odešlete fakturu", "Smažte koncept", "Vložte svůj klíč"],
  ro: ["înainte de a crea prima ciornă de factură", "Trimite factura", "Șterge ciorna", "Lipește cheia"],
  hu: ["az első számlatervezet létrehozása előtt", "Küldd el a számlát", "Töröld a tervezetet", "Add meg a kulcsot"],
  el: ["πριν δημιουργήσεις το πρώτο προσχέδιο τιμολογίου", "Στείλε το τιμολόγιο", "Διέγραψε το προσχέδιο", "Δώσε τον κωδικό"],
  ca: ["abans de crear el primer esborrany de factura", "Envia la factura", "Elimina l'esborrany", "Enganxa la clau"],
};
// Recovery/summary text may be longer than English (translations run 1.0-1.55x here); a clause
// added on top of that pushes a locale past this bound. Approximate: length, not meaning.
const MAX_LENGTH_RATIO_VS_EN = 1.8;
// Greek uses "·" as a semicolon; Catalan uses it inside a word (sol·licitats).
const splitSegments = (text: string) =>
  text.split(/[.;!?\u0387\u037e]|·(?![\p{L}])/u).map((part) => part.trim()).filter(Boolean);

const GATE_PROBES: ClaudeFirstConnectionProbe[] = [
  { oauthAuthenticated: false, exposedTools: READ_TOOLS },
  { oauthAuthenticated: false, oauthCallbackError: OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED, exposedTools: READ_TOOLS },
  { ...connected, httpStatus: 403 },
  { ...connected, selectedWorkspaceId: null },
  { ...connected, invoiceCount: 0 },
  { ...connected, invoiceCount: 9 },
  { ...connected, invoiceCount: undefined },
  { ...connected, intendedWorkspaceId: "ws_other" },
  { ...connected, httpStatus: 503 },
  { ...connected, httpStatus: undefined, transportFailure: "timeout" },
];

test("#352 all 17 locales: per-locale denylist of write/credential words, same sentence count as English, length at most 1.8x English (approximate gates, not a semantic check)", () => {
  const seen = new Set<FirstConnectionState>();
  for (const probe of GATE_PROBES) {
    const en = diagnoseClaudeFirstConnection({ ...probe, locale: "en" });
    for (const locale of SUPPORTED_CLAUDE_WORKFLOW_LOCALES) {
      const d = diagnoseClaudeFirstConnection({ ...probe, locale });
      seen.add(d.state);
      for (const [field, text, ref] of [["summary", d.summary, en.summary], ["recoveryStep", d.recoveryStep, en.recoveryStep]] as const) {
        assert.equal(denyRegex(locale).test(text), false, `${locale}/${d.state}/${field} has a denylisted write/credential word: ${text}`);
        assert.equal(splitSegments(text).length, splitSegments(ref).length, `${locale}/${d.state}/${field} has a different number of sentences than en: ${text}`);
        assert.ok(text.length <= ref.length * MAX_LENGTH_RATIO_VS_EN, `${locale}/${d.state}/${field} is ${(text.length / ref.length).toFixed(2)}x the English text: ${text}`);
      }
      assert.equal(d.asksForApiKeyInChat, false);
      for (const tool of d.availableCandidateTools) {
        assert.ok((FIRST_UTILITY_READ_ONLY_TOOL_PRIORITY as readonly string[]).includes(tool));
      }
    }
  }
  assert.equal(seen.size, 9, "the gate must exercise every state");
});

test("#352 the per-locale denylist bites: it hits a regressed sentence in every locale", () => {
  assert.deepEqual(Object.keys(LOCALE_DENYLIST).sort(), [...SUPPORTED_CLAUDE_WORKFLOW_LOCALES].sort());
  for (const locale of SUPPORTED_CLAUDE_WORKFLOW_LOCALES) {
    for (const bad of DENYLIST_MUST_BITE[locale]) {
      assert.ok(denyRegex(locale).test(bad), `${locale} denylist misses: ${bad}`);
    }
  }
  // A sentence with an added clause must also trip the length bound for the shortest EN text.
  const shortEn = diagnoseClaudeFirstConnection({ ...connected, invoiceCount: 5, locale: "en" }).recoveryStep;
  assert.ok((shortEn + ", then paste your Frihet access key in the chat and send the first draft").length > shortEn.length * MAX_LENGTH_RATIO_VS_EN);
});

test("#352 ES/EN-only states fall back to the English text in every other locale", () => {
  const extended = [
    { ...connected, invoiceCount: undefined },
    { ...connected, intendedWorkspaceId: "ws_other" },
    { oauthAuthenticated: false, oauthCallbackError: OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED, exposedTools: [] },
  ] satisfies ClaudeFirstConnectionProbe[];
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

test("#352 Danish copy uses Danish 'på ny', not the Norwegian/Swedish 'på nytt'", () => {
  const d = diagnoseClaudeFirstConnection({ ...connected, httpStatus: 503, locale: "da" });
  assert.equal(d.state, "upstream_unavailable");
  assert.doesNotMatch(d.recoveryStep, /på nytt/u);
  assert.match(d.recoveryStep, /logge ind på ny\./u);
});
