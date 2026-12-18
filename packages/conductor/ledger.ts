import { Deferred, Effect } from "effect"
import type { Booking } from "../domain/index.ts"
import type { CrmRecord, Outcome } from "./booking.ts"

type Row = {
  fingerprint: string
  service: string
  state: "claimed" | Outcome["state"]
  record: string | null
}

type Admission =
  | { kind: "owner"; done: Deferred.Deferred<Outcome>; fingerprint: string }
  | { kind: "join"; done: Deferred.Deferred<Outcome> }
  | { kind: "existing"; row: Row }
  | { kind: "conflict" }
  | { kind: "missing" }

export type RetryInput = { booking: Booking; traceId: string; revision: string; attempts: number }

export function makeLedger(storage: DurableObjectStorage) {
  const { sql, kv } = storage
  const active = new Map<string, Deferred.Deferred<Outcome>>()
  let initialized = false

  // Keep the insert and waiter registration synchronous in this tenant's DO.
  // SQLite owns the claim. Losing the map can never authorize a second create.
  function admit(scope: string, fingerprint: string | undefined, service: string): Admission {
    if (!initialized) {
      sql.exec(`CREATE TABLE IF NOT EXISTS booking_ledger (
        scope TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, service TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('claimed','succeeded','failed','unknown')),
        record TEXT, CHECK ((state = 'succeeded') = (record IS NOT NULL))
      )`)
      initialized = true
    }
    if (fingerprint !== undefined) {
      const inserted = sql
        .exec(
          `INSERT INTO booking_ledger(scope, fingerprint, service, state)
         VALUES (?, ?, ?, 'claimed') ON CONFLICT(scope) DO NOTHING RETURNING scope`,
          scope,
          fingerprint,
          service,
        )
        .toArray()
      if (inserted.length) {
        const done = Deferred.makeUnsafe<Outcome>()
        active.set(scope, done)
        return { kind: "owner", done, fingerprint }
      }
    }

    const [row] = sql
      .exec<Row>("SELECT fingerprint, service, state, record FROM booking_ledger WHERE scope = ?", scope)
      .toArray()
    if (!row) return { kind: "missing" }
    if (fingerprint !== undefined && fingerprint !== row.fingerprint) return { kind: "conflict" }
    if (row.state === "claimed") {
      const done = active.get(scope)
      if (done) return { kind: "join", done }
      sql.exec("UPDATE booking_ledger SET state = 'unknown' WHERE scope = ? AND state = 'claimed'", scope)
      row.state = "unknown"
    }
    return { kind: "existing", row }
  }

  // Only a definitive refusal retains a private input. Consume its revision
  // together with the SQL claim so a stale tab cannot start another write.
  function retry(scope: string, revision: string) {
    const input = kv.get<RetryInput>("retry:" + scope)
    if (!input || input.revision !== revision || active.has(scope)) return
    const row = storage.transactionSync(() => {
      const [claimed] = sql
        .exec<{ fingerprint: string }>(
          "UPDATE booking_ledger SET state='claimed' WHERE scope=? AND state='failed' RETURNING fingerprint",
          scope,
        )
        .toArray()
      if (claimed) kv.delete("retry:" + scope)
      return claimed
    })
    if (!row) return
    const done = Deferred.makeUnsafe<Outcome>()
    active.set(scope, done)
    return { input, owner: { kind: "owner" as const, fingerprint: row.fingerprint, done } }
  }

  function store(scope: string, outcome: Outcome, retryInput?: RetryInput) {
    const record = outcome.state === "succeeded" ? JSON.stringify(outcome.record) : null
    // A concurrent unsuccessful lookup must never overwrite confirmed evidence.
    storage.transactionSync(() => {
      const update = sql.exec(
        `UPDATE booking_ledger SET state = ?, record = ?
       WHERE scope = ? AND state IN ('claimed', 'unknown')`,
        outcome.state,
        record,
        scope,
      )
      if (retryInput && update.rowsWritten) kv.put("retry:" + scope, retryInput)
    })
  }

  return {
    retry,
    admit: Effect.fn("BookingLedger.admit")(
      (scope: string, fingerprint: string | undefined, service: string) =>
        Effect.try(() => admit(scope, fingerprint, service)),
    ),
    store: Effect.fn("BookingLedger.store")((scope: string, outcome: Outcome, retryInput?: RetryInput) =>
      Effect.try(() => store(scope, outcome, retryInput)),
    ),
    release(scope: string) {
      active.delete(scope)
    },
  }
}

export function savedOutcome(row: Row): Outcome {
  if (row.state === "succeeded" && row.record) {
    const record: CrmRecord = JSON.parse(row.record)
    return { state: "succeeded", record }
  }
  return { state: row.state === "failed" ? "failed" : "unknown" }
}
