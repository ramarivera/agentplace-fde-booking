import { Context, Deferred, Effect, Layer, ManagedRuntime, Option, Schema } from "effect"
import type { Activity, Attempt, Booking, Command, Result } from "../domain/index.ts"
import {
  capabilities,
  digest,
  fingerprint,
  requestCrm,
  serviceName,
  validateBooking,
  type Crm,
  type Outcome,
} from "./booking.ts"
import { makeLedger, savedOutcome } from "./ledger.ts"

type Emit = (event: Omit<Activity, "id">) => void
type Stage = "validation" | "ledger" | "crm" | "reconcile"
type Status =
  | "started"
  | "succeeded"
  | "replayed"
  | "failed"
  | "unknown"
  | "conflict"
  | "invalid"
  | "reconciled"
  | "retry"

function activity(emit: Emit, traceId: string, service: string) {
  const context = { traceId, service, key: "" }
  function start(stage: Stage, message?: string) {
    const startTime = Date.now()
    const publish = (status: Status, message: string, attempt?: Attempt, retryRevision?: string) => {
      const at = Date.now()
      try {
        emit({
          ...context,
          stage,
          status,
          message,
          at,
          duration: attempt?.latencyMs ?? at - startTime,
          attempt,
          retryRevision,
        })
      } catch {
        // A broken stream must not change the durable result or strand joiners.
        console.error("Could not append booking activity", traceId, stage, status)
      }
    }
    if (message) publish("started", message)
    return publish
  }
  return { context, start }
}

const isKey = Schema.is(capabilities.reconcile.input)
const unavailable = {
  error: "DownstreamUnavailableError",
  code: "CRM.DOWNSTREAM_UNAVAILABLE",
  message: "CRM declined the booking.",
}
const unknown = {
  error: "OutcomeUnknownError",
  code: "CONDUCTOR.OUTCOME_UNKNOWN",
  message: "Verify this booking before trying again.",
}

type ConductorShape = { execute: (cmd: Command) => Effect.Effect<Result> }

class Conductor extends Context.Service<Conductor, ConductorShape>()("FormLab/Conductor") {
  static make(storage: DurableObjectStorage, crm: Crm, emit: Emit, tenant: string) {
    return Effect.sync((): ConductorShape => {
      const ledger = makeLedger(storage)

      const execute = Effect.fn("Conductor.execute")(function* (cmd: Command): Effect.fn.Return<Result> {
        const span = yield* Effect.option(Effect.currentSpan)
        const history = cmd.action === "history" && cmd.caller === "operator"
        const manual =
          history && Schema.is(Schema.Struct({ retry: Schema.String }))(cmd.body) ? cmd.body.retry : undefined
        const resumed = manual !== undefined ? ledger.retry(cmd.key, manual) : undefined
        if (manual !== undefined && !resumed)
          return { status: 409, body: { message: "This failure is no longer eligible for retry." } }
        const traceId =
          resumed?.input.traceId ?? (Option.isSome(span) ? span.value.traceId : crypto.randomUUID())
        const { context, start } = activity(emit, traceId, serviceName(resumed?.input.booking ?? cmd.body))
        let idempotencyKey = cmd.key
        const respond = (status: number, body: Result["body"], replayed = false): Result => ({
          status,
          body: { ...body, traceId, idempotencyKey, replayed },
        })
        const result = (outcome: Outcome, replayed: boolean): Result => {
          if (outcome.state === "failed") return respond(503, unavailable, replayed)
          if (outcome.state === "unknown")
            return respond(
              502,
              {
                ...unknown,
                ledgerState: "outcome-unknown",
                reconcileEndpoint: "/api/reconcile/" + encodeURIComponent(idempotencyKey),
              },
              replayed,
            )
          return respond(
            replayed ? 200 : 201,
            {
              status: replayed ? "replayed" : "created",
              ledgerState: "succeeded",
              crmRecord: outcome.record,
            },
            replayed,
          )
        }

        const validation = start("validation", "Checking the request")
        const invalid = (issues: { field: string; message: string }[]) => {
          validation("invalid", "Request validation failed")
          return respond(400, { error: "ValidationError", code: "BOOKING.VALIDATION_FAILED", issues })
        }
        let booking: Booking | undefined = resumed?.input.booking
        let intent: string | undefined
        if (cmd.action === "submit") {
          const decoded = validateBooking(cmd.body)
          if (!decoded.booking) return invalid(decoded.issues)
          booking = decoded.booking
          intent = yield* fingerprint(booking)
          if (idempotencyKey === "") idempotencyKey = "auto_" + intent
        }
        if (!isKey(idempotencyKey)) {
          return invalid([{ field: "idempotencyKey", message: "Provide the booking key." }])
        }

        // Hash an unambiguous tuple so neither activity nor CRM scope exposes caller data.
        const reconcile = cmd.action === "reconcile" || (history && cmd.body === "reconcile")
        const scope = history
          ? cmd.key
          : yield* digest(JSON.stringify([tenant, cmd.caller, capabilities.submit.id, idempotencyKey]))
        context.key = scope
        validation("succeeded", "Request validated")

        const admission = start("ledger", "Checking the booking key")
        const admitted = resumed
          ? Option.some(resumed.owner)
          : yield* Effect.option(ledger.admit(scope, intent, context.service))
        if (Option.isNone(admitted)) {
          admission("failed", "Could not verify the durable claim")
          return respond(503, { error: "LedgerUnavailableError", message: "Booking storage unavailable." })
        }
        const claim = admitted.value
        switch (claim.kind) {
          case "missing":
            admission("failed", "Booking key not found")
            return respond(404, { error: "ReconcileNotFoundError", message: "Booking key not found." })
          case "conflict":
            admission("conflict", "This key belongs to a different booking")
            return respond(409, {
              error: "IdempotencyConflictError",
              code: "CONDUCTOR.IDEMPOTENCY_CONFLICT",
              message: "Booking details differ.",
            })
          case "join": {
            const outcome = yield* Deferred.await(claim.done)
            admission("replayed", "Joined the original booking request")
            return result(outcome, true)
          }
          case "existing": {
            context.service = claim.row.service
            if (history && cmd.body === "conflict" && claim.row.record) {
              const { booking: original } = JSON.parse(claim.row.record) as { booking: Booking }
              const changed = yield* fingerprint({
                ...original,
                notes: original.notes === "changed" ? "new" : "changed",
              })
              if (changed !== claim.row.fingerprint) {
                admission("conflict", "This key belongs to a different booking")
                return respond(409, {
                  error: "IdempotencyConflictError",
                  code: "CONDUCTOR.IDEMPOTENCY_CONFLICT",
                  message: "Booking details differ.",
                })
              }
            }
            if (!reconcile || claim.row.state !== "unknown") {
              const outcome = savedOutcome(claim.row)
              admission(outcome.state === "succeeded" ? "replayed" : outcome.state, "Read the saved outcome")
              return result(outcome, true)
            }
            admission("succeeded", "Found an unresolved claim")
            break
          }
          case "owner":
            admission("succeeded", "Claimed the booking key")
            break
        }

        const dispatch = Effect.fn("Conductor.dispatch")(function* (
          expected: string,
        ): Effect.fn.Return<Outcome> {
          const finish = start(booking ? "crm" : "reconcile")
          let last: Attempt | undefined
          const outcome = yield* requestCrm(
            crm,
            scope,
            expected,
            booking,
            resumed?.input.attempts ?? 0,
            (call) =>
              finish("started", booking ? "Creating the CRM record" : "Looking up the CRM record", call),
            (attempt) => {
              last = attempt
              if (attempt.backoffMs !== undefined)
                finish("retry", "CRM 503. Write declined. Retrying.", attempt)
            },
          )
          const retryInput =
            outcome.state === "failed" && booking && last
              ? { booking, traceId, revision: crypto.randomUUID(), attempts: last.number }
              : undefined
          const stored = yield* Effect.option(ledger.store(scope, outcome, retryInput))
          if (Option.isNone(stored)) {
            finish(
              "unknown",
              outcome.state === "succeeded"
                ? "CRM confirmed the booking. Could not persist the outcome"
                : "Could not persist the outcome",
              last,
            )
            return { state: "unknown" }
          }
          if (outcome.state === "succeeded") {
            if (booking) finish("succeeded", "CRM confirmed the booking", last)
            else finish("reconciled", "Confirmed the original CRM record", last)
          } else if (outcome.state === "failed") {
            finish("failed", "CRM 503. Write declined on all attempts.", last, retryInput?.revision)
          } else {
            finish(
              "unknown",
              last?.httpStatus === undefined
                ? "No CRM response received. Acceptance unknown."
                : "Booking outcome remains unconfirmed",
              last,
            )
          }
          return outcome
        })

        if (claim.kind === "owner") {
          const outcome = yield* dispatch(claim.fingerprint).pipe(
            Effect.onExit((exit) => {
              ledger.release(scope)
              return Deferred.done(claim.done, exit)
            }),
          )
          return result(outcome, false)
        }
        const reconciled = yield* dispatch(claim.row.fingerprint)
        if (reconciled.state === "succeeded")
          return respond(200, {
            status: "reconciled",
            ledgerState: "succeeded",
            crmRecord: reconciled.record,
          })
        return result(reconciled, true)
      })
      return { execute }
    })
  }
}

export function makeConductor(storage: DurableObjectStorage, crm: Crm, emit: Emit, tenant: string) {
  const runtime = ManagedRuntime.make(Layer.effect(Conductor, Conductor.make(storage, crm, emit, tenant)))
  return {
    execute: (cmd: Command): Promise<Result> =>
      runtime.runPromise(Effect.flatMap(Conductor, (service) => service.execute(cmd))),
  }
}
