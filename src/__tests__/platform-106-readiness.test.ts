import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

import {
  ALLOWED_RECEIPT_MIME_TYPES,
  DEFAULT_DEMO_SIGNUP_URL,
  DEMO_SAFE_READ_TOOLS,
  FRIHET_READ_FIRST_SCOPE,
  FRIHET_READ_FIRST_SCOPES,
  FRIHET_WRITE_STEP_UP_SCOPE,
  OPENAI_FILE_PARAM_JSON_SCHEMA,
  QUOTE_ATOMIC_CAS_ERP_GATE,
  evaluateDemoSandboxCall,
  evaluateStepUpAuthorization,
  requiredScopeForOperation,
  validateOpenAiFileDescriptor,
} from "../platform-106/progressive-oauth-and-demo.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("Platform 1.0.6 readiness contracts", () => {
  describe("A. SEP-2350 Progressive Read-First Step-Up OAuth", () => {
    test("exports canonical read-first and step-up scopes", () => {
      assert.equal(FRIHET_READ_FIRST_SCOPE, "frihet:workspace.read");
      assert.equal(FRIHET_WRITE_STEP_UP_SCOPE, "frihet:workspace.manage");
      assert.deepEqual(FRIHET_READ_FIRST_SCOPES, [
        "openid",
        "email",
        "frihet:workspace.read",
      ]);
    });

    test("requiredScopeForOperation enforces read-only vs fail-closed write scopes", () => {
      assert.equal(requiredScopeForOperation({ readOnlyHint: true }), "frihet:workspace.read");
      assert.equal(requiredScopeForOperation({ readOnlyHint: false }), "frihet:workspace.manage");
      assert.equal(requiredScopeForOperation({}), "frihet:workspace.manage");
    });

    test("permits read-only operations under read-first scopes and denies writes with single-scope challenge + client union", () => {
      const resourceMetadataUrl = "https://mcp.frihet.io/.well-known/oauth-protected-resource/mcp";

      const readDecision = evaluateStepUpAuthorization({
        grantedScopes: FRIHET_READ_FIRST_SCOPES,
        toolName: "list_invoices",
        annotations: { readOnlyHint: true },
        resourceMetadataUrl,
      });
      assert.deepEqual(readDecision, {
        allowed: true,
        scope: "frihet:workspace.read",
      });

      const writeDecision = evaluateStepUpAuthorization({
        grantedScopes: FRIHET_READ_FIRST_SCOPES,
        toolName: "create_invoice",
        annotations: { readOnlyHint: false },
        resourceMetadataUrl,
      });
      assert.equal(writeDecision.allowed, false);
      if (!writeDecision.allowed) {
        assert.equal(writeDecision.httpStatus, 403);
        assert.equal(writeDecision.error, "insufficient_scope");
        assert.equal(writeDecision.requiredScope, "frihet:workspace.manage");
        assert.equal(writeDecision.challengeScope, "frihet:workspace.manage");
        assert.deepEqual(writeDecision.clientAccumulatedScopes, [
          "openid",
          "email",
          "frihet:workspace.read",
          "frihet:workspace.manage",
        ]);
        assert.match(writeDecision.wwwAuthenticateHeader, /error="insufficient_scope"/u);
        assert.match(writeDecision.wwwAuthenticateHeader, /scope="frihet:workspace\.manage"/u);
        assert.doesNotMatch(
          writeDecision.wwwAuthenticateHeader,
          /scope="[^"]*frihet:workspace\.read/u,
        );
        assert.match(
          writeDecision.wwwAuthenticateHeader,
          /resource_metadata="https:\/\/mcp\.frihet\.io\/\.well-known\/oauth-protected-resource\/mcp"/u,
        );
      }
    });

    test("fails closed when readOnlyHint is omitted and upgrades when manage scope is granted", () => {
      const resourceMetadataUrl = "https://mcp.frihet.io/.well-known/oauth-protected-resource/mcp";

      const omittedHint = evaluateStepUpAuthorization({
        grantedScopes: ["openid", "email", "frihet:workspace.read"],
        toolName: "mystery_tool",
        annotations: {},
        resourceMetadataUrl,
      });
      assert.equal(omittedHint.allowed, false);
      if (!omittedHint.allowed) {
        assert.equal(omittedHint.requiredScope, "frihet:workspace.manage");
        assert.equal(omittedHint.challengeScope, "frihet:workspace.manage");
      }

      const missingRead = evaluateStepUpAuthorization({
        grantedScopes: ["openid", "email"],
        toolName: "review_today",
        annotations: { readOnlyHint: true },
        resourceMetadataUrl,
      });
      assert.equal(missingRead.allowed, false);
      if (!missingRead.allowed) {
        assert.equal(missingRead.requiredScope, "frihet:workspace.read");
        assert.equal(missingRead.challengeScope, "frihet:workspace.read");
        assert.deepEqual(missingRead.clientAccumulatedScopes, [
          "openid",
          "email",
          "frihet:workspace.read",
        ]);
      }

      const stepUpGrantedForWrite = evaluateStepUpAuthorization({
        grantedScopes: [
          "openid",
          "email",
          "frihet:workspace.read",
          "frihet:workspace.manage",
        ],
        toolName: "create_invoice",
        annotations: { readOnlyHint: false },
        resourceMetadataUrl,
      });
      assert.deepEqual(stepUpGrantedForWrite, {
        allowed: true,
        scope: "frihet:workspace.manage",
      });

      const manageOnlyForRead = evaluateStepUpAuthorization({
        grantedScopes: ["openid", "email", "frihet:workspace.manage"],
        toolName: "list_invoices",
        annotations: { readOnlyHint: true },
        resourceMetadataUrl,
      });
      assert.deepEqual(manageOnlyForRead, {
        allowed: true,
        scope: "frihet:workspace.manage",
      });
    });

    test("sanitizes header parameters against CRLF and quote injection", () => {
      const denied = evaluateStepUpAuthorization({
        grantedScopes: ["openid"],
        toolName: 'bad"\r\nX-Injected: true',
        annotations: { readOnlyHint: false },
        resourceMetadataUrl: 'https://mcp.frihet.io/meta"\r\nEvil: 1',
      });
      assert.equal(denied.allowed, false);
      if (!denied.allowed) {
        assert.doesNotMatch(denied.wwwAuthenticateHeader, /[\r\n]/u);
      }
    });
  });

  describe("B. Zero-Account Demo Sandbox Containment", () => {
    test("DEMO_SAFE_READ_TOOLS matches the curated 29-tool read allowlist", () => {
      assert.equal(DEMO_SAFE_READ_TOOLS.size, 29);
      for (const expected of [
        "review_today",
        "review_monthly_billing",
        "review_invoices",
        "review_expenses",
        "prepare_monthly_billing_plan",
        "prepare_receivables_collection_review",
        "prepare_expense_document_inbox",
        "search_workspace_context",
        "get_business_context",
        "get_daily_operational_brief",
        "get_business_period_summary",
        "get_invoice_payment_link",
        "list_series",
        "period_close_status",
        "list_invoices",
        "get_invoice",
        "search_invoices",
        "list_quotes",
        "get_quote",
        "list_expenses",
        "get_expense",
        "list_clients",
        "get_client",
        "search_clients",
        "list_vendors",
        "get_vendor",
        "search_vendors",
        "list_products",
        "get_product",
      ]) {
        assert.equal(DEMO_SAFE_READ_TOOLS.has(expected), true, `Missing ${expected}`);
      }
      for (const writeTool of [
        "create_invoice",
        "send_invoice",
        "update_draft_invoice",
        "create_expense",
        "period_close",
        "delete_invoice",
      ]) {
        assert.equal(DEMO_SAFE_READ_TOOLS.has(writeTool), false, `Unexpected write tool ${writeTool}`);
      }
    });

    test("passes through live sessions and restricts demo sessions strictly to allowlisted readOnlyHint=true tools", () => {
      const signupUrl = "https://app.frihet.io/signup?source=demo";

      assert.deepEqual(
        evaluateDemoSandboxCall({
          isDemoSession: false,
          toolName: "create_invoice",
          annotations: { readOnlyHint: false },
          signupUrl,
        }),
        { allowed: true, mode: "live" },
      );

      assert.deepEqual(
        evaluateDemoSandboxCall({
          isDemoSession: true,
          toolName: "review_today",
          annotations: { readOnlyHint: true },
          signupUrl,
        }),
        { allowed: true, mode: "demo" },
      );

      const writeBlocked = evaluateDemoSandboxCall({
        isDemoSession: true,
        toolName: "create_invoice",
        annotations: { readOnlyHint: false },
        signupUrl,
      });
      assert.equal(writeBlocked.allowed, false);
      if (!writeBlocked.allowed) {
        assert.equal(writeBlocked.code, "DEMO_READ_ONLY_SIGNUP_REQUIRED");
        assert.equal(writeBlocked.signupUrl, signupUrl);
        assert.match(writeBlocked.message, /create_invoice/u);
      }

      const spoofedNonReadOnly = evaluateDemoSandboxCall({
        isDemoSession: true,
        toolName: "list_invoices",
        annotations: { readOnlyHint: false },
      });
      assert.equal(spoofedNonReadOnly.allowed, false);
      if (!spoofedNonReadOnly.allowed) {
        assert.equal(spoofedNonReadOnly.code, "DEMO_READ_ONLY_SIGNUP_REQUIRED");
        assert.equal(spoofedNonReadOnly.signupUrl, DEFAULT_DEMO_SIGNUP_URL);
      }

      const omittedReadOnlyHint = evaluateDemoSandboxCall({
        isDemoSession: true,
        toolName: "get_invoice",
        annotations: {},
      });
      assert.equal(omittedReadOnlyHint.allowed, false);

      const nonAllowlistedRead = evaluateDemoSandboxCall({
        isDemoSession: true,
        toolName: "list_bank_accounts",
        annotations: { readOnlyHint: true },
        signupUrl,
      });
      assert.equal(nonAllowlistedRead.allowed, false);
      if (!nonAllowlistedRead.allowed) {
        assert.equal(nonAllowlistedRead.code, "DEMO_READ_ONLY_SIGNUP_REQUIRED");
        assert.equal(nonAllowlistedRead.signupUrl, signupUrl);
      }
    });
  });

  describe("C. openai/fileParams Receipt Descriptor & Quote Atomic CAS ERP Gate", () => {
    test("exports exact official OpenAI fileParams schema and receipt MIME allowlist", () => {
      assert.equal(OPENAI_FILE_PARAM_JSON_SCHEMA.type, "object");
      assert.equal(OPENAI_FILE_PARAM_JSON_SCHEMA.additionalProperties, false);
      assert.deepEqual(OPENAI_FILE_PARAM_JSON_SCHEMA.required, ["download_url", "file_id"]);
      assert.deepEqual(Object.keys(OPENAI_FILE_PARAM_JSON_SCHEMA.properties).sort(), [
        "download_url",
        "file_id",
        "file_name",
        "mime_type",
      ]);

      assert.deepEqual(Array.from(ALLOWED_RECEIPT_MIME_TYPES).sort(), [
        "application/pdf",
        "image/heic",
        "image/jpeg",
        "image/png",
        "image/webp",
      ]);
    });

    test("validateOpenAiFileDescriptor accepts valid descriptors and rejects unsafe URLs, MIME types, and extra fields", () => {
      const validFull = validateOpenAiFileDescriptor({
        download_url: "https://files.oaiusercontent.com/receipts/abc123?sig=xyz",
        file_id: "file_01JABC",
        mime_type: "IMAGE/PNG",
        file_name: "march-hosting.png",
      });
      assert.equal(validFull.valid, true);
      if (validFull.valid) {
        assert.equal(validFull.origin, "https://files.oaiusercontent.com");
        assert.equal(validFull.descriptor.mime_type, "image/png");
        assert.equal(validFull.descriptor.file_id, "file_01JABC");
        assert.equal(validFull.descriptor.file_name, "march-hosting.png");
      }

      const validMinimal = validateOpenAiFileDescriptor({
        download_url: "https://cdn.example.com/upload/r1",
        file_id: "file_minimal",
      });
      assert.equal(validMinimal.valid, true);

      assert.equal(validateOpenAiFileDescriptor(null).valid, false);
      assert.equal(validateOpenAiFileDescriptor([]).valid, false);
      assert.equal(
        validateOpenAiFileDescriptor({
          download_url: "https://cdn.example.com/r.pdf",
          file_id: "file_1",
          extra_field: true,
        }).valid,
        false,
      );
      assert.equal(
        validateOpenAiFileDescriptor({
          download_url: "http://cdn.example.com/r.pdf",
          file_id: "file_1",
          mime_type: "application/pdf",
        }).valid,
        false,
      );
      assert.equal(
        validateOpenAiFileDescriptor({
          download_url: "https://user:pass@cdn.example.com/r.pdf",
          file_id: "file_1",
        }).valid,
        false,
      );
      assert.equal(
        validateOpenAiFileDescriptor({
          download_url: "https://127.0.0.1/r.pdf",
          file_id: "file_1",
        }).valid,
        false,
      );
      assert.equal(
        validateOpenAiFileDescriptor({
          download_url: "https://169.254.169.254/latest/meta-data",
          file_id: "file_1",
        }).valid,
        false,
      );
      assert.equal(
        validateOpenAiFileDescriptor({
          download_url: "https://cdn.example.com/payload.html",
          file_id: "file_1",
          mime_type: "text/html",
        }).valid,
        false,
      );
      assert.equal(
        validateOpenAiFileDescriptor({
          download_url: "https://cdn.example.com/r.pdf",
          file_id: "   ",
        }).valid,
        false,
      );
      assert.equal(
        validateOpenAiFileDescriptor({
          download_url: "https://cdn.example.com/r.pdf",
          file_id: "file_1",
          file_name: "bad\nname.pdf",
        }).valid,
        false,
      );
    });

    test("QUOTE_ATOMIC_CAS_ERP_GATE truthfully marks update_draft_quote gated until assertQuotePreconditions", () => {
      assert.equal(QUOTE_ATOMIC_CAS_ERP_GATE.toolName, "update_draft_quote");
      assert.equal(QUOTE_ATOMIC_CAS_ERP_GATE.targetPackageVersion, "1.0.6");
      assert.equal(QUOTE_ATOMIC_CAS_ERP_GATE.ready, false);
      assert.equal(QUOTE_ATOMIC_CAS_ERP_GATE.gated, true);
      assert.deepEqual(QUOTE_ATOMIC_CAS_ERP_GATE.enforcedResourcesInLiveErp, ["invoices"]);
      assert.equal(QUOTE_ATOMIC_CAS_ERP_GATE.missingErpGuard, "assertQuotePreconditions");
      assert.equal(QUOTE_ATOMIC_CAS_ERP_GATE.erpSourceEvidence, "Frihet backend source: invoice update handler");
      assert.equal(
        QUOTE_ATOMIC_CAS_ERP_GATE.summary,
        "The Frihet API enforces ifStatus preconditions only for invoices; update_draft_quote stays gated until it enforces them for quotes.",
      );
      assert.equal(QUOTE_ATOMIC_CAS_ERP_GATE.preconditionParameter, "ifStatus");
    });
  });

  describe("D. Reusable Playbooks 2027 Documentation", () => {
    test("docs/reusable-playbooks-2027.md covers all 4 playbooks, host matrix, and passes leak rules", () => {
      const docPath = resolve(REPO_ROOT, "docs/reusable-playbooks-2027.md");
      const content = readFileSync(docPath, "utf8");

      for (const heading of [
        "1. Monthly Billing Preparation Center",
        "2. Accounts Receivable & Payment-Link Follow-Up",
        "3. Multi-Receipt Expense Inbox & Period Pre-Close",
        "4. Daily Operational Triage",
        "Host Capability & Degradation Matrix",
        "ChatGPT UI / Tasks",
        "Claude Desktop & Web / Schedules",
        "Codex",
        "CLI text-only",
      ]) {
        assert.equal(content.includes(heading), true, `Missing section/host: ${heading}`);
      }

      assert.doesNotMatch(
        content,
        /\b(strategy|roadmap)\b|\b(holded|quickbooks|anfix|contasimple|quipu|odoo|billin|sage|factorial|a3erp|declarando|txerpa|xero|zoho)\b|wrangler (deploy|secret put)|gh release create/iu,
      );
      const leakOutput = execFileSync("bash", ["scripts/no-public-leak.sh"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      });
      assert.match(leakOutput, /no-public-leak: clean/u);
    });
  });
});
