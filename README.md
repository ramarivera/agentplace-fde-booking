# Apex Home Systems: Agentplace FDE Reference Deployment

A production-grade Forward Deployed Engineer reference integration for **Agentplace** built with **Effect v4** (following Effect Conductor architecture), **Alchemy v2** (Infrastructure-as-Effects for Cloudflare Workers + D1), and a live **Mission Control + Chaos Switchboard** console.

## What this proves

This repository implements and verifies every requirement in the Agentplace FDE test task, plus production reliability patterns that matter once an AI agent talks to real customer backends:

1. **5-service customer catalog (Apex Home Systems):**
   - `hvac-tune-up` (HVAC Seasonal Tune-Up, $149, 90 min)
   - `plumbing-emergency` (Emergency Plumbing Dispatch, $215, 60 min)
   - `electrical-panel-audit` (Electrical Panel Inspection, $175, 75 min)
   - `smart-thermostat-install` (Smart Thermostat Installation, $160, 60 min)
   - `water-heater-service` (Water Heater Repair & Flush, $185, 90 min)
2. **Strict boundary validation & per-reason errors:** Effect v4 `Schema` models with branded entity IDs (`RequestId`, `IdempotencyKey`, `CrmRecordId`, `TenantId`, `IntentFingerprint`) and catalog-backed `Schema.TaggedError` classes. Invalid or incomplete payloads return HTTP `400` with field-level issues and invoke the downstream CRM `0` times.
3. **Conductor idempotency law (at-most-once dispatch):**
   - Claims `(tenantId, callerId, capability, idempotencyKey)` atomically before any external HTTP call.
   - Replays the cached CRM record on identical retries (`HTTP 200`, `X-Idempotency-Replayed: true`, zero extra CRM calls).
   - Fails closed with `HTTP 409 IdempotencyConflictError` if the same key arrives with a mutated booking payload.
   - Joins competing concurrent requests on the same key so the downstream CRM is still called once total.
   - Marks interrupted dispatches (connection dropped after the CRM committed) as `outcome-unknown` (`HTTP 502`) and never blindly re-dispatches; `POST /api/reconcile/:key` inspects CRM evidence and reconciles to `succeeded` with zero duplicates.
   - Supports explicit `Idempotency-Key` headers and falls back to a deterministic canonical intent key when an upstream webhook omits the header.
4. **Live Mission Control + Chaos Switchboard (`/`):**
   - Clickable 4-node interactive deployment diagram with live counters and Effect v4 code snippets.
   - One-click chaos toggles (take CRM offline, inject transient 503 + latency, arm mid-flight crash) and scenario triggers.
   - Real-time SSE request stream with `Effect.fn` millisecond span waterfalls.
5. **Multi-tenant Alchemy v2 IaC (`alchemy.run.ts`):** One command provisions an isolated Cloudflare D1 ledger, Mock CRM Worker, and Booking Gateway Worker per customer tenant.

## Deployment diagram

```mermaid
flowchart LR
  Customer["Customer Chat"] --> Luna["Agentplace Luna Agent<br/>(5 Apex Home Services)"]
  Luna -->|"POST /api/bookings<br/>Idempotency-Key + JSON"| Gateway["Cloudflare Worker: booking-gateway<br/>(Effect v4 Conductor + Schema + Effect.fn Spans)"]
  Gateway -->|"1. Atomic Claim / Replay / 409"| Ledger[("Cloudflare D1 SQLite<br/>Idempotency Ledger")]
  Gateway -->|"2. Exponential Retry + X-Idempotency-Key<br/>(Service Binding)"| CRM["Cloudflare Worker: mock-crm<br/>(External CRM + Chaos Switchboard)"]
  Gateway -->|"3. POST /api/reconcile/:key"| CRM
  Operator["FDE / Reviewer Browser"] -->|"SSE + Chaos Toggles"| Gateway
```

## Quick start (local)

Requirements: [Bun](https://bun.sh) 1.3+ (or Node 22+).

```bash
# 1. Install dependencies
bun install

# 2. Typecheck (strict TypeScript + Effect v4 + Alchemy v2)
bun run typecheck

# 3. Run the 7-scenario automated Vitest suite
bun run test

# 4. Start the local Gateway + Mock CRM + Mission Control UI
bun run dev
# Open http://127.0.0.1:8787
```

## Automated test coverage (`test/booking-conductor.test.ts`)

Running `bun run test` drives the real HTTP handlers and Effect v4 service layers and asserts exact downstream CRM invocation counts across 7 scenarios:

1. **Valid submission:** `201 Created`, CRM called once, ledger transitions `admitted -> claimed -> succeeded`.
2. **Incomplete / invalid data:** `400 ValidationError` with field issues (missing email+phone or unknown service slug), CRM called `0` times.
3. **Repeated submission:** `200 OK` replayed with original `CRM-` record ID (tested with both explicit `Idempotency-Key` header and deterministic canonical fallback), CRM called once total per unique booking.
4. **Unavailable downstream service:** CRM offline (`503`), Effect `Schedule.exponential` retries twice (3 attempts total), returns `503 DownstreamUnavailableError`, ledger marked `failed` with no phantom succeeded record.
5. **Concurrent race condition:** 3 simultaneous requests with the same key under CRM latency all resolve to the exact same CRM record ID with `1` CRM POST total.
6. **Mutated intent on same key:** `409 IdempotencyConflictError`, fails closed, CRM called once total.
7. **Mid-flight crash + reconciliation:** CRM commits then drops the connection (`502`), gateway marks `outcome-unknown`, blocks blind re-dispatch, and `POST /api/reconcile/:key` reconciles to `succeeded` with `1` CRM record total.

## Multi-tenant Cloudflare deployment (Alchemy v2)

`alchemy.run.ts` is parameterized by `TENANT_ID`, `TENANT_NAME`, and `STAGE`. Deploying a second customer spins up a completely isolated D1 ledger, Mock CRM Worker, and Booking Gateway Worker:

```bash
# Preview infrastructure plan for default tenant (Apex Home Systems)
TENANT_ID=apex-home STAGE=dev bun run alchemy:plan

# Deploy Apex Home Systems to Cloudflare
TENANT_ID=apex-home STAGE=prod bun run alchemy:deploy

# Spin up an isolated stack for another customer in one command
TENANT_ID=acme-dental TENANT_NAME="Acme Dental" STAGE=prod bun run alchemy:deploy
```

## Webhook API & curl examples

### Submit a booking

```bash
curl -sS -X POST http://127.0.0.1:8787/api/bookings \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: demo-booking-101" \
  -d '{
    "serviceSlug": "hvac-tune-up",
    "customer": {
      "name": "Elena Morales",
      "email": "elena.morales@example.com",
      "phone": "+1-415-555-0142"
    },
    "preferredTime": "2026-12-21T10:00:00Z",
    "notes": "Two-zone heat pump seasonal tune-up"
  }' | jq
```

### Replay the same booking (idempotent, 0 new CRM calls)

Re-run the exact `curl` command above. The gateway returns `HTTP 200`, header `X-Idempotency-Replayed: true`, and the original `crmRecordId`.

### Toggle chaos via API

```bash
# Take downstream CRM offline
curl -sS -X POST http://127.0.0.1:8787/api/chaos \
  -H "Content-Type: application/json" \
  -d '{"offline": true}' | jq

# Restore downstream CRM
curl -sS -X POST http://127.0.0.1:8787/api/chaos \
  -H "Content-Type: application/json" \
  -d '{"offline": false}' | jq
```

## Wiring the Agentplace Luna Agent (Codex MCP prompt)

Once the gateway Worker is deployed (for example `https://apex-home-booking-gateway-prod.<subdomain>.workers.dev`), paste this prompt into Codex with the `@Agentplace` plugin enabled:

```text
@Agentplace Create and publish a customer-facing booking agent using the Luna model for "Apex Home Systems".

Services the agent must offer (exact slugs):
1. hvac-tune-up (HVAC Seasonal Tune-Up, $149, 90 min)
2. plumbing-emergency (Emergency Plumbing Dispatch, $215, 60 min)
3. electrical-panel-audit (Electrical Panel Inspection, $175, 75 min)
4. smart-thermostat-install (Smart Thermostat Installation, $160, 60 min)
5. water-heater-service (Water Heater Repair & Flush, $185, 90 min)

Conversation rules:
- Help the customer pick one of the 5 services.
- Collect customer name, at least one contact method (email or phone), preferred date/time, and optional notes.
- Confirm details before submitting.

Webhook integration:
- Endpoint: POST <GATEWAY_URL>/api/bookings
- Headers: Content-Type: application/json, Idempotency-Key: <unique-per-booking-request-id>
- Body JSON:
  {
    "serviceSlug": "<one of the 5 slugs>",
    "customer": { "name": "...", "email": "...", "phone": "..." },
    "preferredTime": "<ISO timestamp or clear date/window>",
    "notes": "..."
  }
- If HTTP 201 or 200: confirm the booking and share crmRecord.crmRecordId.
- If HTTP 400 (ValidationError): ask the customer for the missing or invalid fields listed in issues[].
- If HTTP 503 (DownstreamUnavailableError): apologize, tell the customer the scheduling system is temporarily unavailable, and offer to retry shortly.
- If HTTP 502 (OutcomeUnknownError): tell the customer their request is being verified and share the requestId without double-booking.
```

## Project layout

```text
.
├── alchemy.run.ts                  # Multi-tenant Alchemy v2 Cloudflare IaC
├── migrations/
│   └── 0001_idempotency_ledger.sql # D1 SQLite ledger schema
├── src/
│   ├── domain/
│   │   ├── catalog.ts              # Apex Home Systems 5-service catalog
│   │   ├── contracts.ts            # Branded IDs & Effect v4 Schema models
│   │   ├── errors.ts               # Per-reason ErrorCatalog & Schema.TaggedError
│   │   └── invariants.ts           # Pure validation & canonical intent hashing
│   ├── services/
│   │   ├── idempotency-ledger.ts   # Atomic claim/replay/conflict (D1 + In-Memory)
│   │   ├── downstream-crm.ts       # Retrying HTTP client + reconciliation lookup
│   │   └── span-collector.ts       # Effect v4 Tracer capturing Effect.fn spans
│   ├── conductor/
│   │   ├── capability-registry.ts  # Declared booking.submit & booking.reconcile actions
│   │   └── booking-conductor.ts    # Effect Conductor execution engine
│   ├── workers/
│   │   ├── booking-gateway.ts      # Gateway Worker + SSE + Mission Control host
│   │   └── mock-crm.ts             # External CRM simulator + chaos switches
│   ├── ui/
│   │   └── mission-control.ts      # Interactive diagram + Chaos Switchboard UI
│   └── server.ts                   # Unified local dev server (bun run dev)
├── test/
│   └── booking-conductor.test.ts   # 7-scenario Vitest suite
├── FIELD_NOTES.md                  # FDE architecture & platform field notes
└── README.md
```
