# FormLab booking gateway

FormLab is a longevity and sports recovery studio with five services. A visitor talks to an Agentplace agent, picks a service, and shares contact details and a preferred time. The gateway validates the payload, guards against duplicate requests, and writes the booking request to a private simulated CRM. A successful response means FormLab recorded the request. Staff still confirm availability separately.

## Live links

- Published Agentplace agent, public, no login required: https://45ynalluffi3.run.agentplace.io
- Live gateway and Mission Control: https://booking-formlab-gateway-live-rkmfsrid4wqz4tkvgipgosea3.ramarivera.workers.dev

Public callers can read `GET /api/services` and `GET /api/health`. Webhook routes (`POST /api/bookings` and `POST /api/reconcile/:key`) require `X-Webhook-Secret`. Mission Control loads publicly, but viewing booking data, using operator controls, and subscribing to the event stream require `OPERATOR_TOKEN`.

## Deployment architecture

```text
  Visitor
     |
     v
+-------------------------------------------------------------+
| Agentplace Agent ("FormLab Booking", gpt-6-luna)            |
|  - agentplace/instruction.md                                |
|  - submit_formlab_booking (session + requestNumber key)     |
|  - reconcile_formlab_booking (same-origin 502 recovery)     |
+-------------------------------------------------------------+
     |  POST /api/bookings  or  POST /api/reconcile/:key
     |  Headers: X-Webhook-Secret on both routes, Idempotency-Key on bookings only
     v
+-------------------------------------------------------------+
| Cloudflare Worker: Gateway (public URL)                     |
|  - Elysia REST + authenticated SSE (/api/events/stream)     |
|  - Effect v4 RPC (/rpc) + Mission Control React SPA         |
|  - Booking Durable Object (SQLite ledger + trace events)    |
+-------------------------------------------------------------+
     |  Private Cloudflare Service Binding: CRM_SERVICE
     |  (no public URL, no gateway secrets)
     v
+-------------------------------------------------------------+
| Cloudflare Worker: MockCrmService (private)                 |
|  - MockCRM Durable Object (SQLite CRM records + chaos)      |
+-------------------------------------------------------------+
```

## Run locally

Use Node 24 and pnpm 10.33.2. At the workspace root, create a private `.dev.vars` file with two different local values for `WEBHOOK_SECRET` and `OPERATOR_TOKEN`. Wrangler reads that file during development. Keep it out of Git.

```nu
pnpm install --frozen-lockfile
pnpm dev
```

Wrangler starts both Workers together. Open the gateway URL it prints and enter your local `OPERATOR_TOKEN`. Choose **New booking** to send a sample request. The dashboard starts empty and shows real events only. To watch requests move through every stage, set **Chaos -> Added latency** to 6500 ms before sending. Select a request to inspect its CRM attempts. Successful requests can be replayed. To test reconciliation, arm the post-acceptance crash, submit once, select the unresolved request, and choose **Reconcile**.

## Agentplace webhook and agent files

The `agentplace/` directory holds the files deployed into Agentplace's `agent-dev-server/`:

- `agentplace/instruction.md`: agent prompt, service catalog, and evidence rules
- `agentplace/formlab.tool.ts`: `submit_formlab_booking` and `reconcile_formlab_booking` tool definitions
- `agentplace/formlab-gateway.ts`: webhook client with deterministic session-based idempotency keys

Read the service catalog at `GET /api/services`. Send JSON to `POST /api/bookings` with `Content-Type: application/json`, `X-Webhook-Secret`, and a stable `Idempotency-Key` for each booking intent:

```json
{
  "serviceSlug": "contrast-therapy",
  "customer": { "name": "Sam Patel", "email": "sam@example.com" },
  "preferredTime": "Next Tuesday at 10:00",
  "notes": "First visit"
}
```

Every customer needs a name and at least an email or a phone number. The five service definitions, USD prices, and durations live in `packages/domain/index.ts`. If a caller omits `Idempotency-Key`, the gateway derives one from normalized booking details. Send distinct keys when two identical bookings are intentionally separate.

| HTTP | Meaning | Next action |
| --- | --- | --- |
| 201 | CRM recorded the request | Keep the CRM ID |
| 200 | Saved response or reconciliation | Use the original CRM ID |
| 400 | Invalid input | Correct the reported fields |
| 401 | Missing or wrong secret | Check webhook configuration |
| 404 | No matching booking key during reconciliation | Check the original key |
| 409 | Key already used with different details | Confirm which intent the caller meant |
| 502 | Acceptance uncertain | POST to the returned `reconcileEndpoint` with the same secret |
| 503 | Storage unavailable or explicit CRM refusals exhausted | Inspect the error and booking history |

## Execution and storage

Elysia handles REST and the authenticated SSE stream. Mission Control sends Effect RPC requests to `/rpc`. Both transports stamp a caller role and call the `Booking` Durable Object's capability executor. Tenant identity comes from deployment configuration. Operator history actions reference stored claims by opaque ID, including after page reload.

Each tenant gets two Workers and two SQLite Durable Objects. The public `Gateway` in `apps/gateway/index.ts` owns `BOOKING` and calls the private `MockCrmService` in `apps/mock-crm/index.ts` through the `CRM_SERVICE` service binding. Only `MockCrmService` owns the `CRM` namespace. It has no public URL and never receives `WEBHOOK_SECRET` or `OPERATOR_TOKEN`.

`Booking` claims a tenant, caller, action, and key before dispatch. Concurrent duplicates join the in-flight request instead of hitting the CRM twice. `MockCRM` commits independently and deduplicates by scope. Only an explicit pre-acceptance refusal allows another attempt, and the conductor stops after three attempts. A lost response or interrupted claim requires matching CRM evidence before the ledger can mark the booking recorded.

The `Booking` object stores trace events without customer fields. Mission Control loads the newest 500 events and resumes SSE with `Last-Event-ID`. A larger gap triggers a fresh snapshot. CRM records and the ledger hold customer fields, so use synthetic data when testing.

## Verification and deployment

```nu
pnpm typecheck
pnpm test
pnpm build
pnpm exec playwright install chromium
pnpm test:browser
```

`pnpm typecheck` also runs the Effect rules through `effect-tsgo`. Each rule in `tsconfig.json` is either an error or off with a reason, so a violation fails the command.

The browser suite runs both built Workers, their service binding, and the dashboard inside Miniflare. Set `CHROME` to an existing Chromium binary to skip the Playwright download. Set `SCREENSHOT` to an absolute PNG path to capture a screenshot during live dispatch.

`pnpm build` runs Vite and a Wrangler dry run for each Worker. Deployment uses Alchemy v2 (`infra/alchemy.run.ts`) with secrets encrypted in `fnox.toml` via an age key stored outside Git. The encrypted values in this repository require my private age key. For your own deployment, use the environment variables below:

```nu
fnox exec -- pnpm alchemy:plan
fnox exec -- pnpm alchemy:deploy --yes
```

If you deploy without `fnox`, export `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `TENANT_ID`, `WEBHOOK_SECRET`, and `OPERATOR_TOKEN` in your shell and run `pnpm alchemy:plan` followed by `pnpm alchemy:deploy --yes`. Set `ALCHEMY_STAGE` explicitly if you want a stable stage name across machines. Keep the local `.alchemy` state directory for future updates. Each tenant gets its own stack.
