import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  SANDBOX_106_ACCEPTED_QUOTE_ID,
  SANDBOX_106_DUPLICATE_TXN_ID,
  SANDBOX_106_EUR_PARTIAL_INVOICE_ID,
  SANDBOX_106_USD_UNKNOWN_INVOICE_ID,
  Sandbox106DemoFrihetClient,
  evaluateDemo106SandboxCall,
  runDemo106FirstUtilityWalkthrough,
  sandbox106ExtraExpenses,
  sandbox106ExtraInvoices,
  sandbox106ExtraQuotes,
  sandbox106ExtraTransactions,
  sandbox106RecurringInvoices,
  sandbox106TimeEntries,
} from "../demo-106/first-utility-demo.js";
import * as baseFixtures from "../demo-fixtures.js";
import { projectInvoicePaymentLinkOutput } from "../invoice-payment-link.js";
import { DEMO_SAFE_READ_TOOLS } from "../platform-106/progressive-oauth-and-demo.js";
import { recurringInvoiceItemOutput, timeSummaryOutput } from "../tools/shared.js";

describe("Demo 1.0.6 First-Utility Sandbox", () => {
  test("does not mutate base demo-fixtures.ts counts or leak non-@example.com emails", async () => {
    assert.equal(baseFixtures.demoClients.length, 5);
    assert.equal(baseFixtures.demoInvoices.length, 9);

    const emailRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;
    const allFixtureArrays = [
      sandbox106RecurringInvoices,
      sandbox106TimeEntries,
      sandbox106ExtraExpenses,
      sandbox106ExtraQuotes,
      sandbox106ExtraInvoices,
      sandbox106ExtraTransactions,
    ];
    const emails: string[] = [];
    const walk = (val: unknown): void => {
      if (val == null) return;
      if (typeof val === "string") {
        const matches = val.match(emailRe);
        if (matches) emails.push(...matches);
        return;
      }
      if (typeof val === "object") {
        for (const v of Object.values(val as Record<string, unknown>)) walk(v);
      }
    };
    walk(allFixtureArrays);
    assert.ok(emails.length > 0, "sandbox fixtures contain at least one synthetic email");
    for (const email of emails) {
      assert.ok(email.endsWith("@example.com"), `email "${email}" must end with @example.com`);
    }
  });

  test("Sandbox106DemoFrihetClient serves deterministic recurring, time, billable expense, accepted quote, FX, and duplicate reconciliation data", async () => {
    const client = new Sandbox106DemoFrihetClient();
    assert.equal(client.isDemoClient, true);

    const recurring = await client.listRecurringInvoices({ status: "active" });
    assert.equal(recurring.total, 2);
    for (const row of recurring.data) {
      assert.equal(recurringInvoiceItemOutput.safeParse(row).success, true);
    }

    const timeSummary = await client.getTimeSummary({ from: "2026-07-01", to: "2026-07-31", groupBy: "project" });
    assert.equal(timeSummaryOutput.safeParse(timeSummary).success, true);
    assert.equal(timeSummary.billableHours, 10.5);
    assert.equal(timeSummary.entryCount, 2);

    const quotes = await client.listQuotes({ status: "accepted" });
    assert.equal(quotes.data.some((q) => q.id === SANDBOX_106_ACCEPTED_QUOTE_ID), true);

    const eurLink = projectInvoicePaymentLinkOutput(
      await client.getInvoicePaymentLink(SANDBOX_106_EUR_PARTIAL_INVOICE_ID),
      SANDBOX_106_EUR_PARTIAL_INVOICE_ID,
    );
    assert.equal(eurLink.currency, "EUR");
    assert.equal(eurLink.amountPaid, 400);
    assert.equal(eurLink.amountDue, 810);
    assert.equal(eurLink.authorityState, "verified");
    assert.ok(eurLink.authorizedPortalUrl?.startsWith("https://app.frihet.io/pay/"));

    const usdLink = projectInvoicePaymentLinkOutput(
      await client.getInvoicePaymentLink(SANDBOX_106_USD_UNKNOWN_INVOICE_ID),
      SANDBOX_106_USD_UNKNOWN_INVOICE_ID,
    );
    assert.equal(usdLink.currency, "USD");
    assert.equal(usdLink.authorityState, "unknown");
    assert.equal(usdLink.amountDue, null);
    assert.equal(usdLink.authorizedPortalUrl, null);

    const suggestions = await client.getBankingTransactionSuggestions(SANDBOX_106_DUPLICATE_TXN_ID);
    assert.equal(suggestions.transactionId, SANDBOX_106_DUPLICATE_TXN_ID);
    assert.equal(suggestions.suggestions.length, 2);
    assert.deepEqual(
      suggestions.suggestions.map((s) => s.documentId).sort(),
      ["demo_exp_106_dup_a", "demo_exp_106_dup_b"],
    );
  });

  test("evaluateDemo106SandboxCall enforces 29 DEMO_SAFE_READ_TOOLS and rejects mutations with READ_ONLY_SANDBOX + signupUrl", () => {
    assert.equal(DEMO_SAFE_READ_TOOLS.size, 29);

    for (const allowedTool of DEMO_SAFE_READ_TOOLS) {
      const ok = evaluateDemo106SandboxCall({
        isDemoSession: true,
        toolName: allowedTool,
        annotations: { readOnlyHint: true },
      });
      assert.equal(ok.allowed, true, `Expected ${allowedTool} to be allowed`);
    }

    for (const mutatingTool of [
      "create_invoice",
      "execute_monthly_billing_batch",
      "convert_quote_to_draft_invoice",
      "create_expense",
      "issue_invoice",
      "delete_invoice",
    ]) {
      const blocked = evaluateDemo106SandboxCall({
        isDemoSession: true,
        toolName: mutatingTool,
        annotations: { readOnlyHint: false },
        signupUrl: "https://app.frihet.io/signup?ref=sandbox106",
      });
      assert.equal(blocked.allowed, false);
      if (!blocked.allowed) {
        assert.equal(blocked.code, "READ_ONLY_SANDBOX");
        assert.equal(blocked.upstreamGateCode, "DEMO_READ_ONLY_SIGNUP_REQUIRED");
        assert.equal(blocked.signupUrl, "https://app.frihet.io/signup?ref=sandbox106");
        assert.match(blocked.remediation, /https:\/\/app\.frihet\.io\/signup\?ref=sandbox106/u);
      }
    }
  });

  test("runDemo106FirstUtilityWalkthrough preserves the 52-tool surface, validates cold-start clarity, and keeps payloads bounded", async () => {
    const report = await runDemo106FirstUtilityWalkthrough();

    assert.equal(report.registeredToolCount, 52);
    assert.equal(report.demoAllowlistSize, 29);
    assert.equal(report.stepsToFirstUtility, 1);
    assert.equal(report.totalReadSteps, 4);
    assert.ok(report.totalPayloadBytes > 0 && report.totalPayloadBytes < 100_000);
    assert.ok(report.maxStepPayloadBytes < 40_000);
    for (const step of report.stepMetrics) {
      assert.equal(step.isError, false, `Step ${step.toolName} errored unexpectedly`);
    }

    assert.equal(report.walkthroughHighlights.recurringTemplateCount, 2);
    assert.equal(report.walkthroughHighlights.unbilledBillableHours, 10.5);
    assert.equal(report.walkthroughHighlights.billableExpenseCount, 1);
    assert.equal(report.walkthroughHighlights.acceptedUnconvertedQuoteCount, 1);
    assert.equal(report.walkthroughHighlights.eurPartialAmountDue, 810);
    assert.equal(report.walkthroughHighlights.usdUnknownAuthorityAmountDue, null);
    assert.deepEqual(
      [...report.walkthroughHighlights.separatedCurrencies].sort(),
      ["EUR", "USD"],
    );
    assert.equal(report.walkthroughHighlights.expenseInboxDuplicateCount, 1);

    assert.equal(report.reconciliationPreview.candidateCount, 2);
    assert.equal(report.reconciliationPreview.autoSelected, null);
    assert.equal(report.reconciliationPreview.mutationsExecuted, 0);

    assert.deepEqual(report.coldStartClarity, {
      zeroAccountRequired: true,
      noEmptyListsOnCoreCycles: true,
      currenciesSeparated: true,
      unknownAuthorityNotInvented: true,
      mutatingToolsBlockedWithSignupUrl: true,
      noHourlyRatesInvented: true,
    });
  });
});
