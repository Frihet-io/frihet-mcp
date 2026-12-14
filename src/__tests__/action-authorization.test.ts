/**
 * Verification tests for src/action-authorization.ts (Frente 2 Runtime boundary).
 *
 * Ensures mutating flows require verifiable authorization, fresh resource state,
 * bound effect + recipient/target, valid Idempotency-Key, and readback-only 409
 * conflict recovery — with zero backend writes on rejection or cancellation.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  classifyIdempotencyConflict,
  computeResourceStateDigest,
  DEFAULT_AUTHORIZATION_MAX_AGE_MS,
  verifyActionAuthorization,
  type ActionResourceSnapshot,
} from "../action-authorization.js";

function baseSnapshot(overrides: Partial<ActionResourceSnapshot> = {}): ActionResourceSnapshot {
  return {
    resourceType: "invoice",
    resourceId: "inv_001",
    status: "draft",
    updatedAt: "2026-12-14T10:00:00.000Z",
    documentNumber: null,
    total: 1210,
    currency: "EUR",
    recipientOrTarget: "billing@acme.example",
    ...overrides,
  };
}

describe("computeResourceStateDigest", () => {
  test("is deterministic across key insertion order and changes on server drift", async () => {
    const a = await computeResourceStateDigest(
      baseSnapshot({ extra: { b: 2, a: "one" } }),
    );
    const b = await computeResourceStateDigest({
      currency: "EUR",
      total: 1210,
      status: "draft",
      resourceId: "inv_001",
      resourceType: "invoice",
      recipientOrTarget: "billing@acme.example",
      documentNumber: null,
      updatedAt: "2026-12-14T10:00:00.000Z",
      extra: { a: "one", b: 2 },
    });
    assert.equal(a, b);
    assert.match(a, /^[0-9a-f]{64}$/u);

    const driftedStatus = await computeResourceStateDigest(baseSnapshot({ status: "sent" }));
    const driftedAmount = await computeResourceStateDigest(baseSnapshot({ total: 1211 }));
    assert.notEqual(a, driftedStatus);
    assert.notEqual(a, driftedAmount);
  });

  test("rejects non-finite numbers and empty identifiers", async () => {
    await assert.rejects(() => computeResourceStateDigest(baseSnapshot({ total: Number.NaN })));
    await assert.rejects(() => computeResourceStateDigest(baseSnapshot({ resourceId: "  " })));
  });
});

describe("verifyActionAuthorization fail-closed gates", () => {
  test("admits matching fresh state, recipient binding, human confirmation, and idempotency key", async () => {
    const writes: string[] = [];
    const snapshot = baseSnapshot();
    const digest = await computeResourceStateDigest(snapshot);
    const fetchedAt = "2026-12-14T10:00:00.000Z";
    const nowMs = Date.parse(fetchedAt) + 15_000;

    const decision = await verifyActionAuthorization({
      humanConfirmed: true,
      sourceChannel: "conversation",
      presented: {
        stateDigest: digest,
        fetchedAt,
        binding: {
          toolName: "send_invoice",
          resourceType: "invoice",
          resourceId: "inv_001",
          intendedEffect: "send_email",
          recipientOrTarget: "billing@acme.example",
        },
      },
      current: {
        snapshot,
        toolName: "send_invoice",
        intendedEffect: "send_email",
        recipientOrTarget: "billing@acme.example",
      },
      idempotencyKey: "send_inv_001_20261214",
      nowMs,
    });

    assert.equal(decision.ok, true);
    if (decision.ok) {
      writes.push(`send_invoice:${decision.idempotencyKey}:${decision.stateDigest}`);
    }
    assert.equal(writes.length, 1);
  });

  test("cancellation or missing/non-boolean confirmation executes zero writes", async () => {
    const writes: string[] = [];
    const snapshot = baseSnapshot();
    const digest = await computeResourceStateDigest(snapshot);
    const fetchedAt = "2026-12-14T10:00:00.000Z";

    for (const [label, humanConfirmed, cancelled] of [
      ["cancelled", true, true],
      ["not confirmed", false, false],
      ["string true", "true", false],
    ] as const) {
      const decision = await verifyActionAuthorization({
        humanConfirmed,
        cancelled,
        sourceChannel: "mcp_app_ui",
        presented: {
          stateDigest: digest,
          fetchedAt,
          binding: {
            toolName: "issue_invoice",
            resourceType: "invoice",
            resourceId: "inv_001",
            intendedEffect: "fiscal_submit",
            recipientOrTarget: "AEAT",
          },
        },
        current: {
          snapshot: baseSnapshot({ recipientOrTarget: "AEAT" }),
          toolName: "issue_invoice",
          intendedEffect: "fiscal_submit",
          recipientOrTarget: "AEAT",
        },
        idempotencyKey: "issue_inv_001_key",
        nowMs: Date.parse(fetchedAt) + 1_000,
      });
      assert.equal(decision.ok, false, label);
      if (decision.ok) writes.push("unexpected");
    }
    assert.deepEqual(writes, []);
  });

  test("rejects stale snapshots, drifted state, changed recipient/effect, and missing idempotencyKey", async () => {
    const writes: string[] = [];
    const snapshot = baseSnapshot();
    const digest = await computeResourceStateDigest(snapshot);
    const fetchedAt = "2026-12-14T10:00:00.000Z";
    const freshNow = Date.parse(fetchedAt) + 5_000;

    const executeIfAllowed = async (overrides: Partial<Parameters<typeof verifyActionAuthorization>[0]>) => {
      const decision = await verifyActionAuthorization({
        humanConfirmed: true,
        sourceChannel: "conversation",
        presented: {
          stateDigest: digest,
          fetchedAt,
          binding: {
            toolName: "send_invoice",
            resourceType: "invoice",
            resourceId: "inv_001",
            intendedEffect: "send_email",
            recipientOrTarget: "billing@acme.example",
          },
        },
        current: {
          snapshot,
          toolName: "send_invoice",
          intendedEffect: "send_email",
          recipientOrTarget: "billing@acme.example",
        },
        idempotencyKey: "send_inv_001_20261214",
        nowMs: freshNow,
        ...overrides,
      });
      if (decision.ok) writes.push(decision.stateDigest);
      return decision;
    };

    const stale = await executeIfAllowed({
      nowMs: Date.parse(fetchedAt) + DEFAULT_AUTHORIZATION_MAX_AGE_MS + 1,
    });
    assert.equal(stale.ok, false);
    if (!stale.ok) assert.equal(stale.code, "STALE_AUTHORIZATION_WINDOW");

    const drifted = await executeIfAllowed({
      current: {
        snapshot: baseSnapshot({ status: "sent", total: 9999 }),
        toolName: "send_invoice",
        intendedEffect: "send_email",
        recipientOrTarget: "billing@acme.example",
      },
    });
    assert.equal(drifted.ok, false);
    if (!drifted.ok) assert.equal(drifted.code, "RESOURCE_STATE_DRIFT");

    const wrongRecipient = await executeIfAllowed({
      current: {
        snapshot,
        toolName: "send_invoice",
        intendedEffect: "send_email",
        recipientOrTarget: "attacker@other.example",
      },
    });
    assert.equal(wrongRecipient.ok, false);
    if (!wrongRecipient.ok) assert.equal(wrongRecipient.code, "EFFECT_RECIPIENT_MISMATCH");

    const badKey = await executeIfAllowed({ idempotencyKey: "short" });
    assert.equal(badKey.ok, false);
    if (!badKey.ok) assert.equal(badKey.code, "MISSING_OR_INVALID_IDEMPOTENCY_KEY");

    assert.deepEqual(writes, []);
  });
});

describe("classifyIdempotencyConflict", () => {
  test("409 IDEMPOTENCY_REQUEST_IN_PROGRESS forbids retrying with a new key and requires readback", () => {
    const classified = classifyIdempotencyConflict({
      statusCode: 409,
      code: "IDEMPOTENCY_REQUEST_IN_PROGRESS",
      message: "Request with this Idempotency-Key is still in flight",
    });
    assert.equal(classified.isConflictInProgress, true);
    assert.equal(classified.retryWithNewKeyAllowed, false);
    assert.equal(classified.recoveryAction, "readback_required");
    assert.match(classified.guidance, /Read back/i);

    const other = classifyIdempotencyConflict(new Error("Temporary 503"));
    assert.equal(other.isConflictInProgress, false);
    assert.equal(other.recoveryAction, "none");
  });
});
