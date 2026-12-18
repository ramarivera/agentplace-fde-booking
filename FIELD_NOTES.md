# Agentplace integration notes

## What the local runtime established

- Repeated requests can arrive before the first CRM response. A durable claim controls dispatch and concurrent callers wait for the same result.
- A lost response differs from an explicit refusal. The mock CRM can commit to SQLite, await storage sync and throw across the Durable Object boundary. The gateway can then recover the existing record by lookup.
- A storage failure can also occur after CRM acceptance. The integration suite injects a failing SQLite update, evicts the objects and checks that recovery creates no duplicate.
- An SSE reconnect can miss work between a snapshot and stream setup. The snapshot includes its cursor and the stream replays later events before delivering live updates.

## Still to verify with a live Agentplace agent

Check header support, whether retries preserve the same booking key, how field issues reach the conversation, and whether the agent can follow a reconciliation URL. Local tests use the webhook contract directly. They make no claim about hosted agent behavior.
