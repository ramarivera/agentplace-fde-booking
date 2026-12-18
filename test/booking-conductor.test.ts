import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBookingGatewayApp, type BookingGatewayApp } from "../src/workers/booking-gateway.ts";
import { createMockCrmApp, type MockCrmApp } from "../src/workers/mock-crm.ts";

function validPayload(overrides: Record<string, unknown> = {}) {
  return {
    serviceSlug: "hvac-tune-up",
    customer: {
      name: "Elena Morales",
      email: "elena.morales@example.com",
      phone: "+1-415-555-0142",
    },
    preferredTime: "2026-12-21T10:00:00Z",
    notes: "Two-zone heat pump seasonal tune-up",
    ...overrides,
  };
}

describe("Agentplace FDE Booking Conductor (Effect v4)", () => {
  let crm: MockCrmApp;
  let gateway: BookingGatewayApp;

  beforeEach(() => {
    crm = createMockCrmApp("apex-home");
    gateway = createBookingGatewayApp({
      tenantId: "apex-home",
      tenantName: "Apex Home Systems",
      stage: "test",
      crmBaseUrl: "http://mock-crm.test",
      crmFetch: (input, init) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        return crm.fetch(req);
      },
      maxRetries: 2,
      baseDelayMs: 5,
    });
  });

  afterEach(async () => {
    await gateway.dispose();
  });

  it("1. accepts a valid submission -> 201, CRM called once, ledger succeeded", async () => {
    const res = await gateway.fetch(
      new Request("http://gateway.test/api/bookings", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "key-valid-001",
        },
        body: JSON.stringify(validPayload()),
      })
    );

    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, any>;
    expect(body.status).toBe("created");
    expect(body.replayed).toBe(false);
    expect(body.ledgerState).toBe("succeeded");
    expect(body.crmRecord.crmRecordId).toMatch(/^CRM-/);
    expect(body.crmRecord.serviceSlug).toBe("hvac-tune-up");
    expect(crm.getPostInvocations()).toBe(1);
    expect(crm.getRecords()).toHaveLength(1);
  });

  it("2. rejects incomplete or invalid data -> 400 ValidationError, CRM called 0 times", async () => {
    // Missing both email and phone
    const resMissingContact = await gateway.fetch(
      new Request("http://gateway.test/api/bookings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          serviceSlug: "plumbing-emergency",
          customer: { name: "Alex Rivera" },
          preferredTime: "2026-12-22T15:00:00Z",
        }),
      })
    );

    expect(resMissingContact.status).toBe(400);
    const body1 = (await resMissingContact.json()) as Record<string, any>;
    expect(body1.error).toBe("ValidationError");
    expect(body1.code).toBe("BOOKING.VALIDATION_FAILED");
    expect(Array.isArray(body1.issues)).toBe(true);
    expect(body1.issues.length).toBeGreaterThan(0);

    // Invalid service slug not in the 5-service catalog
    const resBadService = await gateway.fetch(
      new Request("http://gateway.test/api/bookings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validPayload({ serviceSlug: "roof-replacement" })),
      })
    );

    expect(resBadService.status).toBe(400);
    const body2 = (await resBadService.json()) as Record<string, any>;
    expect(body2.error).toBe("ValidationError");

    expect(crm.getPostInvocations()).toBe(0);
    expect(crm.getRecords()).toHaveLength(0);
  });

  it("3. replays repeated submission (same key + same intent) -> 200 replayed, CRM called ONCE total", async () => {
    const payload = validPayload({ serviceSlug: "electrical-panel-audit" });

    const first = await gateway.fetch(
      new Request("http://gateway.test/api/bookings", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "key-repeat-001",
        },
        body: JSON.stringify(payload),
      })
    );
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as Record<string, any>;

    const second = await gateway.fetch(
      new Request("http://gateway.test/api/bookings", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "key-repeat-001",
        },
        body: JSON.stringify(payload),
      })
    );
    expect(second.status).toBe(200);
    expect(second.headers.get("x-idempotency-replayed")).toBe("true");
    const secondBody = (await second.json()) as Record<string, any>;
    expect(secondBody.status).toBe("replayed");
    expect(secondBody.replayed).toBe(true);
    expect(secondBody.crmRecord.crmRecordId).toBe(firstBody.crmRecord.crmRecordId);

    // Also prove deterministic fallback key works when Idempotency-Key header is omitted
    const noHeader1 = await gateway.fetch(
      new Request("http://gateway.test/api/bookings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validPayload({ serviceSlug: "water-heater-service" })),
      })
    );
    const noHeader2 = await gateway.fetch(
      new Request("http://gateway.test/api/bookings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validPayload({ serviceSlug: "water-heater-service" })),
      })
    );
    expect(noHeader1.status).toBe(201);
    expect(noHeader2.status).toBe(200);
    expect(crm.getPostInvocations()).toBe(2);
    expect(crm.getRecords()).toHaveLength(2);
  });

  it("4. handles unavailable downstream service -> retries with backoff, returns 503, no phantom succeeded record", async () => {
    crm.setChaos({ offline: true });

    const res = await gateway.fetch(
      new Request("http://gateway.test/api/bookings", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "key-offline-001",
        },
        body: JSON.stringify(validPayload()),
      })
    );

    expect(res.status).toBe(503);
    const body = (await res.json()) as Record<string, any>;
    expect(body.error).toBe("DownstreamUnavailableError");
    expect(body.code).toBe("CRM.DOWNSTREAM_UNAVAILABLE");
    // 1 initial attempt + 2 retries = 3 total attempts
    expect(crm.getPostInvocations()).toBe(3);
    expect(crm.getRecords()).toHaveLength(0);

    const eventsRes = await gateway.fetch(new Request("http://gateway.test/api/events"));
    const events = (await eventsRes.json()) as Record<string, any>;
    const rec = events.ledgerRecords.find((r: any) => r.idempotencyKey === "key-offline-001");
    expect(rec).toBeDefined();
    expect(rec.state).toBe("failed");
    expect(rec.crmRecord).toBeUndefined();
  });

  it("5. deduplicates competing concurrent requests with the same key -> CRM called ONCE total", async () => {
    crm.setChaos({ latencyMs: 60 });
    const payload = validPayload({ serviceSlug: "smart-thermostat-install" });

    const [r1, r2, r3] = await Promise.all([
      gateway.fetch(
        new Request("http://gateway.test/api/bookings", {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": "key-race-001" },
          body: JSON.stringify(payload),
        })
      ),
      gateway.fetch(
        new Request("http://gateway.test/api/bookings", {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": "key-race-001" },
          body: JSON.stringify(payload),
        })
      ),
      gateway.fetch(
        new Request("http://gateway.test/api/bookings", {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": "key-race-001" },
          body: JSON.stringify(payload),
        })
      ),
    ]);

    const bodies = (await Promise.all([r1.json(), r2.json(), r3.json()])) as Record<string, any>[];
    const crmIds = new Set(bodies.map((b) => b.crmRecord.crmRecordId));
    expect(crmIds.size).toBe(1);
    expect([r1.status, r2.status, r3.status].sort()).toEqual([200, 200, 201]);
    expect(crm.getPostInvocations()).toBe(1);
    expect(crm.getRecords()).toHaveLength(1);
  });

  it("6. rejects mutated intent with the same key -> 409 IdempotencyConflictError, fails closed, CRM called ONCE", async () => {
    const first = await gateway.fetch(
      new Request("http://gateway.test/api/bookings", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "key-mutate-001" },
        body: JSON.stringify(validPayload({ serviceSlug: "hvac-tune-up" })),
      })
    );
    expect(first.status).toBe(201);

    const mutated = await gateway.fetch(
      new Request("http://gateway.test/api/bookings", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "key-mutate-001" },
        body: JSON.stringify(validPayload({ serviceSlug: "plumbing-emergency" })),
      })
    );
    expect(mutated.status).toBe(409);
    const body = (await mutated.json()) as Record<string, any>;
    expect(body.error).toBe("IdempotencyConflictError");
    expect(body.code).toBe("CONDUCTOR.IDEMPOTENCY_CONFLICT");
    expect(body.existingFingerprint).not.toBe(body.incomingFingerprint);
    expect(crm.getPostInvocations()).toBe(1);
    expect(crm.getRecords()).toHaveLength(1);
  });

  it("7. marks interrupted dispatch as outcome-unknown and reconciles cleanly with zero duplicate creation", async () => {
    crm.setChaos({ crashAfterAccept: true });

    const interrupted = await gateway.fetch(
      new Request("http://gateway.test/api/bookings", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "key-crash-001" },
        body: JSON.stringify(validPayload({ serviceSlug: "water-heater-service" })),
      })
    );

    expect(interrupted.status).toBe(502);
    const errBody = (await interrupted.json()) as Record<string, any>;
    expect(errBody.error).toBe("OutcomeUnknownError");
    expect(errBody.code).toBe("CONDUCTOR.OUTCOME_UNKNOWN");
    expect(errBody.reconcileEndpoint).toBe("/api/reconcile/key-crash-001");
    expect(crm.getPostInvocations()).toBe(1);
    expect(crm.getRecords()).toHaveLength(1);

    // Re-submitting the same key must NOT blindly re-dispatch!
    const reAttempt = await gateway.fetch(
      new Request("http://gateway.test/api/bookings", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "key-crash-001" },
        body: JSON.stringify(validPayload({ serviceSlug: "water-heater-service" })),
      })
    );
    expect(reAttempt.status).toBe(502);
    expect(crm.getPostInvocations()).toBe(1);

    // Now reconcile via POST /api/reconcile/:key
    const reconcileRes = await gateway.fetch(
      new Request("http://gateway.test/api/reconcile/key-crash-001", {
        method: "POST",
      })
    );
    expect(reconcileRes.status).toBe(200);
    const recBody = (await reconcileRes.json()) as Record<string, any>;
    expect(recBody.status).toBe("reconciled");
    expect(recBody.ledgerState).toBe("succeeded");
    expect(recBody.crmRecord.crmRecordId).toMatch(/^CRM-/);
    expect(crm.getPostInvocations()).toBe(1);
    expect(crm.getRecords()).toHaveLength(1);
  });
});
