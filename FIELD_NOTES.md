# FDE Field Notes: Effect v4 Conductor + Agentplace Integration

This memo captures concrete engineering patterns from building the **Apex Home Systems** reference deployment, plus open verification slots for real **Agentplace Luna** and `@Agentplace` Codex MCP authoring observations once the live agent is wired.

## 1. Backend & Integration Patterns Built Here

### Deterministic fallback idempotency when webhook headers are missing
Many conversational agent builders let you configure a webhook URL and JSON body, but do not automatically generate a stable per-intent `Idempotency-Key` header across LLM tool retries. To prevent duplicate CRM records even when an agent omits `Idempotency-Key`, `BookingConductor` supports two modes:
- **Preferred:** Caller supplies `Idempotency-Key` (or `X-Idempotency-Key`). The conductor binds `(tenantId, callerId, capability, key)` to the canonical intent fingerprint, replays on identical retries, and fails closed with `409` if the key is reused with a mutated payload.
- **Fallback:** When no header is sent, the gateway derives a deterministic canonical key (`auto_<tenant>_<fingerprint>`) from normalized service, customer contact, and preferred time. Duplicate submits from the same conversation replay safely without double-creating in the CRM.

### Separating clean unavailability (503) from ambiguous outcomes (502)
Retrying a `503` before the downstream CRM commits is safe. Blindly retrying a dropped connection after the CRM may have committed causes duplicate bookings.
- `DownstreamCrmClient` applies bounded exponential backoff (`Schedule.exponential`) only to retryable `DownstreamUnavailableError` failures.
- When an ambiguous drop occurs (`crashAfterAccept`), the ledger transitions `claimed -> outcome-unknown` and refuses automatic re-dispatch. Operators or agents reconcile via `POST /api/reconcile/:key`, which queries the CRM by idempotency key and promotes the ledger to `succeeded` with zero duplicates.

### Multi-tenant Cloudflare provisioning with Alchemy v2
Using Alchemy v2 (`alchemy.run.ts`), each customer deployment is a typed Effect program rather than hand-edited `wrangler.toml` files. Passing `TENANT_ID=acme-dental STAGE=prod` isolates the D1 ledger, service bindings, and Worker routes automatically.

## 2. Live Agentplace Luna & Codex MCP Field Notes (To Be Populated After Wiring)

> Note: These items are intentionally left as explicit observation checkpoints to be filled in with real findings after wiring the Luna agent through `@Agentplace` in Codex (never fabricated ahead of time).

- [ ] **Webhook header ergonomics:** Does Agentplace's webhook connector allow dynamic per-turn `Idempotency-Key` headers, or only static auth headers?
- [ ] **Error payload handling by Luna:** How reliably does Luna translate structured `400 ValidationError.issues[]` and `503 DownstreamUnavailableError` JSON responses into clear customer follow-up questions?
- [ ] **Codex `@Agentplace` MCP authoring flow:** Friction points, schema sync latency, or preview/publish round-trip gaps encountered while building and publishing the 5-service agent via MCP.
- [ ] **Recommended platform improvements for the Agentplace product team:** Concrete, prioritized product suggestions based on the live run.
