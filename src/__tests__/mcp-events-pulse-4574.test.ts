import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  BRAND_SURFACE_NAME,
  EventOptInDisabledError,
  MCP_EVENTS_SPEC_VERSION,
  McpEventsPulseEngine,
  PULSE_EVENT_TOPICS,
  VOLUNTARY_DISCONNECTION_COPY,
  createDefaultPulsePreferences,
  evaluateCalmAllClearState,
  formatPulseEventPayload,
  isMcpEventsExperimentalEnabled,
  mapPulseTopicToPlaybookAction,
} from "../events/mcp-events-pulse.js";

function createFakeClock(initialIso: string): {
  nowMs: () => number;
  advanceMs: (deltaMs: number) => void;
} {
  let current = Date.parse(initialIso);
  return {
    nowMs: () => current,
    advanceMs: (deltaMs: number) => {
      current += deltaMs;
    },
  };
}

describe("MCP Events & Now/Pulse (#4574)", () => {
  test("fails closed when FRIHET_MCP_EVENTS_EXPERIMENTAL is missing or false and defaults opt-in to false", () => {
    assert.equal(isMcpEventsExperimentalEnabled({}), false);
    assert.equal(
      isMcpEventsExperimentalEnabled({ FRIHET_MCP_EVENTS_EXPERIMENTAL: "false" }),
      false,
    );
    assert.equal(
      isMcpEventsExperimentalEnabled({ FRIHET_MCP_EVENTS_EXPERIMENTAL: "1" }),
      false,
    );
    assert.equal(
      isMcpEventsExperimentalEnabled({ FRIHET_MCP_EVENTS_EXPERIMENTAL: "true" }),
      true,
    );

    const defaults = createDefaultPulsePreferences("ws_alpha", "usr_1");
    assert.equal(defaults.optIn, false);
    assert.equal(defaults.showAmountsOnLockScreen, false);
    assert.equal(defaults.minSeverity, "actionable");
    assert.deepEqual(defaults.topics, [...PULSE_EVENT_TOPICS]);

    const disabledEngine = new McpEventsPulseEngine({ env: {} });
    assert.throws(
      () => disabledEngine.setPreferences({ ...defaults, optIn: true }),
      EventOptInDisabledError,
    );
    assert.throws(
      () =>
        disabledEngine.publish({
          workspaceId: "ws_alpha",
          topic: "receivables.overdue",
          severity: "actionable",
          entityId: "inv_1",
          stateHash: "hash_1",
        }),
      EventOptInDisabledError,
    );
    assert.throws(
      () =>
        disabledEngine.replaySinceCursor({
          workspaceId: "ws_alpha",
          principalId: "usr_1",
        }),
      EventOptInDisabledError,
    );

    // Even when experimental flag is on, principal optIn=false must not deliver events
    const enabledEngine = new McpEventsPulseEngine({
      env: { FRIHET_MCP_EVENTS_EXPERIMENTAL: "true" },
    });
    enabledEngine.setPreferences(defaults);
    const blockedPublish = enabledEngine.publish({
      workspaceId: "ws_alpha",
      topic: "receivables.overdue",
      severity: "critical",
      entityId: "inv_1",
      stateHash: "hash_1",
    });
    assert.equal(blockedPublish.delivered, false);
    assert.equal(blockedPublish.deduplicated, false);
    assert.equal(blockedPublish.queuedDuringVoluntaryDisconnection, false);
  });

  test("preserves brand invariant Frihet, spec version, and trilingual voluntary disconnection copy", () => {
    assert.equal(BRAND_SURFACE_NAME, "Frihet");
    assert.equal(MCP_EVENTS_SPEC_VERSION, "2026-07-28");
    assert.deepEqual(VOLUNTARY_DISCONNECTION_COPY, {
      es: "Tiempo libre",
      en: "Free time",
      sv: "Tid för frihet",
    });
    assert.equal(PULSE_EVENT_TOPICS.length, 7);

    const engine = new McpEventsPulseEngine({
      env: { FRIHET_MCP_EVENTS_EXPERIMENTAL: "true" },
      nowMs: createFakeClock("2026-07-28T09:00:00.000Z").nowMs,
    });
    engine.setPreferences({
      ...createDefaultPulsePreferences("ws_brand", "usr_brand"),
      optIn: true,
    });
    const res = engine.publish({
      workspaceId: "ws_brand",
      topic: "receivables.collected",
      severity: "actionable",
      entityId: "inv_99",
      stateHash: "paid_v1",
      deepLinkUri: "frihet://invoices/inv_99",
      recordCount: 1,
    });
    assert.equal(res.delivered, true);
    assert.equal(res.delivery?.brandSurfaceName, "Frihet");
    assert.equal(res.delivery?.specVersion, "2026-07-28");
    assert.equal(res.delivery?.payload.brandSurfaceName, "Frihet");
    assert.equal(res.delivery?.payload.structuredPayload.brandSurfaceName, "Frihet");
  });

  test("enforces lock-screen redaction for amounts and PII while unlocking monetary summary only when authenticated and opted in", () => {
    const rawEvent = {
      workspaceId: "ws_privacy",
      topic: "receivables.overdue" as const,
      severity: "actionable" as const,
      entityId: "inv_4574",
      stateHash: "overdue_30d",
      deepLinkUri: "frihet://invoices/inv_4574",
      recordCount: 2,
      amount: 1250.5,
      total: 1513.11,
      currency: "EUR",
      formattedAmount: "1.513,11 EUR",
      clientName: "Acme Iberia SL",
      clientTaxId: "B12345678",
      iban: "ES91 2100 0418 4502 0005 1332",
      email: "billing@acme-iberia.example",
      summary: "2 overdue invoices for Acme Iberia SL (B12345678): 1.513,11 EUR",
      notificationText:
        "2 overdue invoices totaling €1,513.11 for B12345678 / ES91 2100 0418 4502 0005 1332 (billing@acme-iberia.example)",
      metadata: {
        amount: 1250.5,
        clientTaxId: "B12345678",
        iban: "ES9121000418450200051332",
        email: "billing@acme-iberia.example",
        note: "Contact billing@acme-iberia.example about €1,513.11",
      },
    };

    // Case 1: Lock screen with showAmountsOnLockScreen=false -> redact amounts + PII
    const lockedHidden = formatPulseEventPayload(rawEvent, {
      lockScreenSurface: true,
      showAmountsOnLockScreen: false,
      sessionAuthenticated: true,
    });
    assert.equal(lockedHidden.redacted, true);
    assert.equal(lockedHidden.amountsVisible, false);
    assert.equal(lockedHidden.deepLinkUri, "frihet://invoices/inv_4574");
    assert.equal(lockedHidden.recordCount, 2);
    assert.equal(lockedHidden.structuredPayload.amount, undefined);
    assert.equal(lockedHidden.structuredPayload.total, undefined);
    assert.equal(lockedHidden.structuredPayload.formattedAmount, undefined);
    const hiddenSerialized = JSON.stringify(lockedHidden);
    for (const forbidden of [
      "1250.5",
      "1513.11",
      "1.513,11",
      "1,513.11",
      "B12345678",
      "ES91",
      "billing@acme-iberia.example",
    ]) {
      assert.equal(
        hiddenSerialized.includes(forbidden),
        false,
        `Locked payload must not contain ${forbidden}`,
      );
    }

    // Case 2: Lock screen with showAmountsOnLockScreen=true but unauthenticated -> still redacted
    const lockedUnauth = formatPulseEventPayload(rawEvent, {
      lockScreenSurface: true,
      showAmountsOnLockScreen: true,
      sessionAuthenticated: false,
    });
    assert.equal(lockedUnauth.redacted, true);
    assert.equal(lockedUnauth.amountsVisible, false);
    assert.equal(lockedUnauth.structuredPayload.total, undefined);

    // Case 3: Authenticated + showAmountsOnLockScreen=true -> exposes monetary summary, still scrubs PII
    const unlocked = formatPulseEventPayload(rawEvent, {
      lockScreenSurface: true,
      showAmountsOnLockScreen: true,
      sessionAuthenticated: true,
    });
    assert.equal(unlocked.redacted, false);
    assert.equal(unlocked.amountsVisible, true);
    assert.equal(unlocked.structuredPayload.amount, 1250.5);
    assert.equal(unlocked.structuredPayload.total, 1513.11);
    assert.equal(unlocked.structuredPayload.formattedAmount, "1.513,11 EUR");
    assert.ok(unlocked.notificationText.includes("1,513.11") || unlocked.notificationText.includes("1.513,11"));
    const unlockedSerialized = JSON.stringify(unlocked);
    for (const pii of ["B12345678", "ES91", "billing@acme-iberia.example"]) {
      assert.equal(
        unlockedSerialized.includes(pii),
        false,
        `Even unlocked notification must withhold PII (${pii})`,
      );
    }

    // Fail-closed on non-frihet:// deep link
    assert.throws(
      () =>
        formatPulseEventPayload(
          { ...rawEvent, deepLinkUri: "https://example.com/phish" },
          {
            lockScreenSurface: true,
            showAmountsOnLockScreen: false,
            sessionAuthenticated: true,
          },
        ),
      /frihet:\/\//,
    );
  });

  test("supports Tiempo libre queuing, critical bypass, deterministic sha256Hex dedup, catch-up replay, and evicted-cursor resync", () => {
    const clock = createFakeClock("2026-07-28T20:00:00.000Z");
    const engine = new McpEventsPulseEngine({
      env: { FRIHET_MCP_EVENTS_EXPERIMENTAL: "true" },
      maxBufferPerWorkspace: 2,
      nowMs: clock.nowMs,
    });

    engine.setPreferences({
      workspaceId: "ws_quiet",
      principalId: "usr_quiet",
      optIn: true,
      topics: ["receivables.overdue", "fiscal.deadline_upcoming", "quotes.accepted"],
      minSeverity: "actionable",
      showAmountsOnLockScreen: false,
      voluntaryDisconnection: {
        enabled: true,
        quietUntilIso: "2026-07-29T08:00:00.000Z",
        locale: "es",
      },
    });

    // 1. Non-critical event during Tiempo libre is suppressed for immediate push and queued
    const queued1 = engine.publish({
      workspaceId: "ws_quiet",
      topic: "receivables.overdue",
      severity: "actionable",
      entityId: "inv_1",
      stateHash: "v1",
      amount: 300,
    });
    assert.equal(queued1.delivered, false);
    assert.equal(queued1.deduplicated, false);
    assert.equal(queued1.queuedDuringVoluntaryDisconnection, true);
    assert.equal(queued1.cursor, "evt_seq_1");
    assert.equal(queued1.delivery, undefined);

    // 2. Duplicate (workspaceId, topic, entityId, stateHash) is deduplicated
    const dup = engine.publish({
      workspaceId: "ws_quiet",
      topic: "receivables.overdue",
      severity: "actionable",
      entityId: "inv_1",
      stateHash: "v1",
      amount: 300,
    });
    assert.equal(dup.delivered, false);
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.queuedDuringVoluntaryDisconnection, false);

    // 3. Critical event bypasses voluntary disconnection and delivers immediately
    const critical = engine.publish({
      workspaceId: "ws_quiet",
      topic: "fiscal.deadline_upcoming",
      severity: "critical",
      entityId: "mod_303_q3",
      stateHash: "due_24h",
    });
    assert.equal(critical.delivered, true);
    assert.equal(critical.queuedDuringVoluntaryDisconnection, false);
    assert.equal(critical.cursor, "evt_seq_2");
    assert.equal(
      critical.delivery?.dedupKey,
      createHash("sha256")
        .update(JSON.stringify(["ws_quiet", "fiscal.deadline_upcoming", "mod_303_q3", "due_24h"]))
        .digest("hex"),
    );

    // Catch-up replay recovers both queued and critical events in order
    const catchUp = engine.replaySinceCursor({
      workspaceId: "ws_quiet",
      principalId: "usr_quiet",
    });
    assert.equal(catchUp.cursorExpired, false);
    assert.equal(catchUp.resyncRequired, false);
    assert.equal(catchUp.nextCursor, "evt_seq_2");
    assert.deepEqual(
      catchUp.events.map((e) => ({
        cursor: e.cursor,
        queued: e.queuedDuringVoluntaryDisconnection,
        label: e.disconnectionLabel,
      })),
      [
        { cursor: "evt_seq_1", queued: true, label: "Tiempo libre" },
        { cursor: "evt_seq_2", queued: false, label: undefined },
      ],
    );

    // Incremental replay from evt_seq_1 returns only evt_seq_2
    const incremental = engine.replaySinceCursor({
      workspaceId: "ws_quiet",
      principalId: "usr_quiet",
      sinceCursor: "evt_seq_1",
    });
    assert.equal(incremental.cursorExpired, false);
    assert.equal(incremental.resyncRequired, false);
    assert.deepEqual(incremental.events.map((e) => e.cursor), ["evt_seq_2"]);

    // Advance clock past quietUntilIso -> actionable event delivers immediately and evicts evt_seq_1
    clock.advanceMs(13 * 60 * 60 * 1000);
    const postQuiet = engine.publish({
      workspaceId: "ws_quiet",
      topic: "quotes.accepted",
      severity: "actionable",
      entityId: "quo_77",
      stateHash: "accepted_v1",
    });
    assert.equal(postQuiet.delivered, true);
    assert.equal(postQuiet.queuedDuringVoluntaryDisconnection, false);
    assert.equal(postQuiet.cursor, "evt_seq_3");

    // Publish 4th event so buffer [evt_seq_3, evt_seq_4] evicts evt_seq_2; replaying from evt_seq_1 expires!
    const fourth = engine.publish({
      workspaceId: "ws_quiet",
      topic: "receivables.overdue",
      severity: "actionable",
      entityId: "inv_2",
      stateHash: "v1",
    });
    assert.equal(fourth.cursor, "evt_seq_4");

    const expired = engine.replaySinceCursor({
      workspaceId: "ws_quiet",
      principalId: "usr_quiet",
      sinceCursor: "evt_seq_1",
    });
    assert.equal(expired.cursorExpired, true);
    assert.equal(expired.resyncRequired, true);
    assert.deepEqual(expired.events, []);
    assert.equal(expired.nextCursor, "evt_seq_4");

    // Cursor evt_seq_2 === oldestSeq(3) - 1 has zero gap and replays [3, 4] cleanly
    const boundary = engine.replaySinceCursor({
      workspaceId: "ws_quiet",
      principalId: "usr_quiet",
      sinceCursor: "evt_seq_2",
    });
    assert.equal(boundary.cursorExpired, false);
    assert.equal(boundary.resyncRequired, false);
    assert.deepEqual(boundary.events.map((e) => e.cursor), ["evt_seq_3", "evt_seq_4"]);
  });

  test("enforces strict cross-workspace isolation on publish, dedup, and cursor replay", () => {
    const engine = new McpEventsPulseEngine({
      env: { FRIHET_MCP_EVENTS_EXPERIMENTAL: "true" },
      nowMs: createFakeClock("2026-07-28T10:00:00.000Z").nowMs,
    });

    engine.setPreferences({
      ...createDefaultPulsePreferences("ws_one", "usr_1"),
      optIn: true,
    });
    engine.setPreferences({
      ...createDefaultPulsePreferences("ws_two", "usr_2"),
      optIn: true,
    });

    const pubOne = engine.publish({
      workspaceId: "ws_one",
      topic: "quotes.accepted",
      severity: "actionable",
      entityId: "quo_shared_id",
      stateHash: "same_hash",
    });
    const pubTwo = engine.publish({
      workspaceId: "ws_two",
      topic: "quotes.accepted",
      severity: "actionable",
      entityId: "quo_shared_id",
      stateHash: "same_hash",
    });

    assert.equal(pubOne.delivered, true);
    assert.equal(pubTwo.delivered, true);
    assert.notEqual(pubOne.delivery?.dedupKey, pubTwo.delivery?.dedupKey);

    const replayOne = engine.replaySinceCursor({
      workspaceId: "ws_one",
      principalId: "usr_1",
    });
    assert.equal(replayOne.events.length, 1);
    assert.equal(replayOne.events[0].workspaceId, "ws_one");

    const replayTwo = engine.replaySinceCursor({
      workspaceId: "ws_two",
      principalId: "usr_2",
    });
    assert.equal(replayTwo.events.length, 1);
    assert.equal(replayTwo.events[0].workspaceId, "ws_two");

    // Passing a higher cursor from another workspace fails closed with resyncRequired
    engine.publish({
      workspaceId: "ws_one",
      topic: "receivables.collected",
      severity: "actionable",
      entityId: "inv_extra",
      stateHash: "paid",
    });
    const foreignCursorReplay = engine.replaySinceCursor({
      workspaceId: "ws_two",
      principalId: "usr_2",
      sinceCursor: "evt_seq_2",
    });
    assert.equal(foreignCursorReplay.cursorExpired, true);
    assert.equal(foreignCursorReplay.resyncRequired, true);
    assert.deepEqual(foreignCursorReplay.events, []);

    // Cross-principal preference isolation on replay + hyphenated CIF + suffix money keys
    engine.setPreferences({
      workspaceId: "ws_shared_replay",
      principalId: "usr_unlocked",
      optIn: true,
      topics: ["receivables.overdue"],
      minSeverity: "actionable",
      showAmountsOnLockScreen: true,
    });
    engine.setPreferences({
      ...createDefaultPulsePreferences("ws_shared_replay", "usr_locked"),
      optIn: true,
      topics: ["receivables.overdue"],
      showAmountsOnLockScreen: false,
    });
    const sharedPub = engine.publish({
      workspaceId: "ws_shared_replay",
      topic: "receivables.overdue",
      severity: "actionable",
      entityId: "inv_shared",
      stateHash: "v1",
      amount: 999.99,
      formattedAmount: "999.99 EUR",
      sessionAuthenticated: true,
      summary: "CIF B-12345678 overdue 999.99 EUR",
      metadata: { invoiceAmount: 999.99, paidTotal: 250, statusLabel: "overdue" },
    });
    assert.equal(sharedPub.delivered, true);

    const lockedReplay = engine.replaySinceCursor({
      workspaceId: "ws_shared_replay",
      principalId: "usr_locked",
      sessionAuthenticated: true,
      lockScreenSurface: true,
    });
    assert.equal(lockedReplay.events.length, 1);
    const lockedPayload = lockedReplay.events[0].payload;
    assert.equal(lockedPayload.amountsVisible, false);
    assert.equal("amount" in lockedPayload.structuredPayload, false);
    const lockedSerialized = JSON.stringify(lockedPayload);
    assert.equal(lockedSerialized.includes("999.99"), false);
    assert.equal(lockedSerialized.includes("250"), false);
    assert.equal(lockedSerialized.includes("B-12345678"), false);
  });

  test("evaluates calm all-clear state strictly fail-closed", () => {
    assert.equal(
      evaluateCalmAllClearState({
        offline: true,
        pendingItemsCount: 0,
        sources: [{ source: "invoices", status: "ready" }],
      }).isAllClearVerified,
      false,
    );

    assert.equal(
      evaluateCalmAllClearState({
        offline: false,
        pendingItemsCount: 0,
        sources: [],
      }).isAllClearVerified,
      false,
    );

    const staleState = evaluateCalmAllClearState({
      offline: false,
      pendingItemsCount: 0,
      sources: [
        { source: "invoices", status: "ready" },
        { source: "banking", status: "stale" },
        { source: "expenses", status: "error" },
      ],
    });
    assert.equal(staleState.isAllClearVerified, false);
    assert.deepEqual(staleState.degradedSources, ["banking", "expenses"]);

    assert.equal(
      evaluateCalmAllClearState({
        offline: false,
        pendingItemsCount: 2,
        sources: [{ source: "invoices", status: "ready" }],
      }).isAllClearVerified,
      false,
    );

    const verified = evaluateCalmAllClearState({
      offline: false,
      pendingItemsCount: 0,
      sources: [
        { source: "invoices", status: "ready" },
        { source: "banking", status: "ready" },
      ],
    });
    assert.equal(verified.isAllClearVerified, true);
    assert.deepEqual(verified.degradedSources, []);
  });

  test("maps all Pulse topics to deterministic read-first MCP playbooks", () => {
    const overdue = mapPulseTopicToPlaybookAction("receivables.overdue");
    assert.equal(overdue.recommendedReadTool, "review_today");
    assert.equal(overdue.followUpWriteTool, "get_invoice_payment_link");
    assert.equal(overdue.requiresConfirmation, false);

    const acceptedQuote = mapPulseTopicToPlaybookAction("quotes.accepted");
    assert.equal(acceptedQuote.recommendedReadTool, "get_quote");
    assert.equal(acceptedQuote.followUpWriteTool, "convert_quote_to_invoice_draft");
    assert.equal(acceptedQuote.requiresConfirmation, true);

    const missingReceipt = mapPulseTopicToPlaybookAction("expenses.missing_receipt");
    assert.equal(missingReceipt.recommendedReadTool, "review_expenses");
    assert.equal(missingReceipt.requiresConfirmation, false);

    const recon = mapPulseTopicToPlaybookAction("reconciliation.exception");
    assert.equal(recon.recommendedReadTool, "review_reconciliation");
    assert.equal(recon.requiresConfirmation, false);

    for (const topic of PULSE_EVENT_TOPICS) {
      const action = mapPulseTopicToPlaybookAction(topic);
      assert.ok(action.recommendedReadTool.length > 0);
      assert.ok(action.title.length > 0);
    }

    assert.throws(
      () => mapPulseTopicToPlaybookAction("unknown.topic" as never),
      RangeError,
    );
  });
});
