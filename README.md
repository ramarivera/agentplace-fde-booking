# FormLab booking gateway

FormLab is a longevity and sports recovery studio. An Agentplace agent submits a preferred time and contact details. The gateway creates a booking request in a simulated CRM. A successful response confirms the request was recorded. A staff member still needs to confirm availability.

## Run locally

Use Node 24 and pnpm 10.33.2. At the workspace root, create a private `.dev.vars` file with two different local values for `WEBHOOK_SECRET` and `OPERATOR_TOKEN`. Wrangler reads that file during development. Keep it out of Git.

```nu
pnpm install --frozen-lockfile
pnpm dev
```

Wrangler starts both Workers together. Open the gateway URL it prints and enter the operator token. Choose **New booking** to send a sample request. The dashboard starts empty and only displays actual events. To see the travelers complete a full cycle, set **Chaos → Added latency** to 6500 ms before sending. Select a request to inspect its stages and replay it. To try reconciliation, arm the post-acceptance crash, submit once, select the unresolved request and choose **Reconcile**.

## Agentplace webhook

Read the current catalog at `GET /api/services`. Send JSON to `POST /api/bookings` with `Content-Type: application/json`, `X-Webhook-Secret` and a stable `Idempotency-Key` for each booking intent.

```json
{
  "serviceSlug": "contrast-therapy",
  "customer": {"name": "Sam Patel", "email": "sam@example.com"},
  "preferredTime": "Next Tuesday at 10:00",
  "notes": "First visit"
}
```

The customer needs a name and at least one of email or phone. The five service definitions, USD prices and durations live in `packages/domain/index.ts`. If the caller omits its key, the gateway derives one from normalized booking details. Supply distinct keys for intentionally separate identical requests.

| HTTP | Meaning | Next action |
| --- | --- | --- |
| 201 | CRM recorded the request | Keep the CRM ID |
| 200 | Saved response or reconciliation | Use the original CRM ID |
| 400 | Invalid input | Correct the reported fields |
| 401 | Missing or incorrect secret | Check webhook configuration |
| 409 | Key already used with different details | Check which intent the caller meant |
| 502 | Acceptance uncertain | POST to the returned reconcileEndpoint with the same secret |
| 503 | Storage unavailable or all explicit CRM refusals exhausted | Inspect the error and booking history |

## Execution and storage

Elysia handles REST and the authenticated SSE stream. Mission Control sends Effect RPC requests to `/rpc`. Both transports stamp a caller role and enter the Booking object's capability executor. Tenant identity comes from deployment configuration. Operator history actions address a stored claim by its opaque reference, including after reload.

Each tenant has two Workers and two SQLite Durable Objects. The public `Gateway` in `apps/gateway/index.ts` owns `BOOKING`. It calls the private `MockCrmService` in `apps/mock-crm/index.ts` through the `CRM_SERVICE` service binding. Only the CRM Worker owns the `CRM` namespace. It has no public URL and receives neither gateway secret.

Booking claims a tenant, caller, action and key before dispatch. Concurrent duplicates join the running request. MockCRM commits independently and deduplicates by scope. Only an explicit pre-acceptance refusal allows another attempt. The conductor stops after three attempts. A lost response or interrupted claim requires matching CRM evidence before the ledger can become successful.

The Booking object persists trace events without customer fields. Mission Control reads the newest 500 events and resumes SSE using Last-Event-ID. A larger gap triggers a fresh snapshot. Metrics describe this window. CRM records and the ledger contain customer details. Use synthetic data for this demo.

## Verification and delivery

```nu
pnpm typecheck
pnpm test
pnpm build
pnpm exec playwright install chromium
pnpm test:browser
```

The browser check uses both built Workers, their service binding and the site in Miniflare. Set `CHROME` to an existing Chromium executable to use it instead of installing one. Set `SCREENSHOT` to an absolute PNG path for a capture during live dispatch.

`pnpm build` runs Vite and a Wrangler dry run for each Worker. For cloud deployment, configure Cloudflare credentials, `TENANT_ID`, `WEBHOOK_SECRET` and `OPERATOR_TOKEN` in the deployment environment. Run `pnpm alchemy:plan` and then `pnpm alchemy:deploy` from the workspace root. Keep the local Alchemy state for subsequent changes. Each tenant gets its own stack. Alchemy declares `Gateway` as the previous host of `MockCRM` so existing stages can transfer that SQLite namespace. On a fresh stage it creates a namespace. This does not import earlier D1 data.
