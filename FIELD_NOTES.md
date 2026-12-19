# Agentplace integration notes

## What the local runtime established

- Repeated requests can arrive before the first CRM response returns. A durable claim controls dispatch so concurrent callers wait for the same result.
- A lost response differs from an explicit refusal. The mock CRM can commit to SQLite, flush storage, and throw across the Durable Object boundary. The gateway then recovers the existing record by lookup instead of creating a second one.
- A storage failure can also happen after CRM acceptance. The integration suite injects a failing SQLite update, evicts the Durable Objects, and checks that recovery creates no duplicate.
- An SSE reconnect can miss events between a snapshot and stream setup. The snapshot returns its cursor and the stream replays later events before sending live updates.

## FormLab Booking on Agentplace, 2026-12-18

Project `45ynalluffi3` runs on Agentplace template 13.0.9. Preview lives at https://45ynalluffi3-preview.run.agentplace.io/agent/45ynalluffi3/preview and requires website sign-in. The live published agent is public at https://45ynalluffi3.run.agentplace.io.

### Platform observations

- Executor exposed 21 Agentplace MCP actions. Project creation accepted a caller-chosen creation key, but `open_project_session` rejected a caller-chosen key with "Invalid or future session creation key. Refresh the session listing for a new key." Passing `newSessionKey` from `list_project_sessions` fixed it.
- Template 13.0.9 already set `AGENT_CONFIG.modelId = 'gpt-6-luna'` in `agent-dev-server/src/config.ts` with low reasoning and fast processing. That differed from the model guide, which listed Astra as the default.
- The server reads `FORMLAB_WEBHOOK_URL` and `FORMLAB_WEBHOOK_SECRET` from the runtime environment. The exposed MCP catalog has no environment setter, so both values had to be entered in Configure -> Environment in the Agentplace UI. Saving environment changes restarts the dev server. Preview and Published run separate environments.
- Preview compilation missed a server TypeScript error where Zod inference made the spread payload's required fields optional. We replaced the spread with explicit field construction and an explicit contact-method check. Preview compiled again, but the separate TypeScript check timed out with HTTP 502.

### Agent wiring

- Copy `agentplace/instruction.md` to `agent-dev-server/src/instruction.md` and both TypeScript files to `agent-dev-server/src/bl/tools/impl/`.
- In `bl/messaging/tool-registry.factory.ts`, import `SubmitFormLabBooking` and `ReconcileFormLabBooking` from `../tools/impl/formlab.tool.ts`. In `createPlatformTools`, when `sessionKey` is present, pass it to each constructor and register both tools with `add`.
- Set `FORMLAB_WEBHOOK_URL` to `https://booking-formlab-gateway-live-rkmfsrid4wqz4tkvgipgosea3.ramarivera.workers.dev/api/bookings` and `FORMLAB_WEBHOOK_SECRET` to the gateway's matching secret.
- `submit_formlab_booking` hashes the session key and `requestNumber` so retries reuse the same `Idempotency-Key`. `reconcile_formlab_booking` builds the same-origin lookup URL. A timeout before headers arrive has no trace ID, so keeping the same session and `requestNumber` is what prevents duplicates. A new chat gets a new key.

### Live verification and publish

- Local mocked HTTP checks covered payload shape, stable and distinct keys, receipt requirements, validation, authorization, conflicts, uncertain outcomes, recovery, and transport failure.
- One live Preview chat verified the end-to-end path with synthetic details for Maya Lin requesting Whole-body cryotherapy. Luna called `submit_formlab_booking` on the first turn after confirmation, the gateway returned `HTTP 201` on attempt 1 in 176 ms, and the saved record matched CRM ID `CRM-aeb8e18d-9a26-43d5-b249-4032c1a45420` and trace `24a03b346f57fe71751dc648be9e3ea6` in Mission Control. That booking used 7 credits.
- `publish_agent` published the saved build with `visibility: "public"`, `requireLogin: false`, and `isAllowToRemix: false` to https://45ynalluffi3.run.agentplace.io (HTTP 200 verified, 0 credits spent). I verified the booking flow in Preview and the public URL after publishing. I haven't verified a booking in the published environment.
