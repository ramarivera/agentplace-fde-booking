import { Context, Effect, Layer, Option, Schema, Tracer } from "effect";
import {
  BookingSubmissionInput,
  IdempotencyKey,
  RequestId,
  TenantId,
  type BookingSuccessPayload,
  type KeySource,
  type ReconciliationResult,
} from "../domain/contracts.ts";
import {
  ErrorCatalog,
  IdempotencyConflictError,
  OutcomeUnknownError,
  ReconcileNotFoundError,
  ValidationError,
  type BookingConductorError,
  type ValidationIssue,
} from "../domain/errors.ts";
import {
  buildLedgerScopeKey,
  computeIntentFingerprint,
  deriveFallbackIdempotencyKey,
  validateBookingInvariants,
} from "../domain/invariants.ts";
import { DownstreamCrmClient } from "../services/downstream-crm.ts";
import { IdempotencyLedger } from "../services/idempotency-ledger.ts";
import { CapabilityRegistry } from "./capability-registry.ts";

export interface SubmitCallerContext {
  readonly tenantId: TenantId;
  readonly callerId: string;
  readonly rawIdempotencyKey?: string;
}

export interface BookingConductorShape {
  readonly submit: (
    rawInput: unknown,
    caller: SubmitCallerContext
  ) => Effect.Effect<BookingSuccessPayload, BookingConductorError>;
  readonly reconcile: (
    rawKey: string
  ) => Effect.Effect<ReconciliationResult, BookingConductorError>;
}

function extractSchemaIssues(err: unknown): readonly ValidationIssue[] {
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
    const lines = err.message
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .slice(0, 6);
    if (lines.length > 0) {
      return lines.map((msg) => {
        const fieldMatch = msg.match(/\["?([a-zA-Z0-9_.-]+)"?\]/);
        return {
          field: fieldMatch?.[1] ?? "payload",
          message: msg.slice(0, 220),
        };
      });
    }
  }
  return [{ field: "payload", message: "Invalid booking request payload." }];
}

export class BookingConductor extends Context.Service<
  BookingConductor,
  BookingConductorShape
>()("BookingConductor") {
  static readonly make = Effect.gen(function* () {
    const ledger = yield* IdempotencyLedger;
    const crm = yield* DownstreamCrmClient;

    const validatePayload = Effect.fn("BookingConductor.validatePayload")(function* (
      rawInput: unknown
    ) {
      const capability = CapabilityRegistry["booking.submit"];
      const decoded = yield* Schema.decodeUnknownEffect(capability.inputSchema)(rawInput).pipe(
        Effect.mapError(
          (schemaErr) =>
            new ValidationError({
              code: ErrorCatalog.ValidationError.code,
              httpStatus: ErrorCatalog.ValidationError.httpStatus,
              message: "Booking request failed schema validation.",
              issues: extractSchemaIssues(schemaErr),
            })
        )
      );

      const invariantIssues = validateBookingInvariants(decoded);
      if (invariantIssues.length > 0) {
        return yield* Effect.fail(
          new ValidationError({
            code: ErrorCatalog.ValidationError.code,
            httpStatus: ErrorCatalog.ValidationError.httpStatus,
            message: "Booking request is missing required contact or scheduling fields.",
            issues: invariantIssues,
          })
        );
      }

      return decoded;
    });

    const submit = Effect.fn("BookingConductor.submit")(function* (
      rawInput: unknown,
      caller: SubmitCallerContext
    ): Effect.fn.Return<BookingSuccessPayload, BookingConductorError> {
      const currentSpan = yield* Effect.serviceOption(Tracer.ParentSpan);
      const traceId = Option.isSome(currentSpan) ? currentSpan.value.traceId : undefined;

      yield* Effect.annotateCurrentSpan("tenantId", caller.tenantId);
      yield* Effect.annotateCurrentSpan("callerId", caller.callerId);
      yield* Effect.annotateCurrentSpan("capability", "booking.submit");

      // 1. Validate at the boundary before claiming or calling downstream CRM.
      const input: BookingSubmissionInput = yield* validatePayload(rawInput);

      // 2. Canonical intent fingerprint + caller-scoped idempotency key.
      const intentFingerprint = computeIntentFingerprint(
        caller.tenantId,
        "booking.submit",
        input
      );

      const trimmedHeaderKey = caller.rawIdempotencyKey?.trim();
      const keySource: KeySource =
        trimmedHeaderKey && trimmedHeaderKey.length > 0 ? "header" : "deterministic-fallback";
      const idempotencyKey: IdempotencyKey =
        keySource === "header" && trimmedHeaderKey
          ? IdempotencyKey.make(trimmedHeaderKey.slice(0, 160))
          : deriveFallbackIdempotencyKey(caller.tenantId, intentFingerprint);

      const scopeKey = buildLedgerScopeKey({
        tenantId: caller.tenantId,
        callerId: caller.callerId,
        capability: "booking.submit",
        idempotencyKey,
      });

      const requestId = RequestId.make(`req_${crypto.randomUUID().slice(0, 12)}`);
      yield* Effect.annotateCurrentSpan("idempotencyKey", idempotencyKey);
      yield* Effect.annotateCurrentSpan("keySource", keySource);

      // 3. Atomically claim dispatch before any external side effect.
      const claim = yield* ledger.claimOrGet({
        scopeKey,
        tenantId: caller.tenantId,
        callerId: caller.callerId,
        idempotencyKey,
        keySource,
        intentFingerprint,
        requestId,
        request: input,
        traceId,
      });

      if (claim.kind === "conflict") {
        yield* Effect.annotateCurrentSpan("outcome", "conflict");
        return yield* Effect.fail(
          new IdempotencyConflictError({
            code: ErrorCatalog.IdempotencyConflictError.code,
            httpStatus: ErrorCatalog.IdempotencyConflictError.httpStatus,
            idempotencyKey,
            existingFingerprint: claim.existing.intentFingerprint,
            incomingFingerprint: intentFingerprint,
            message:
              "Idempotency key was already used with a different booking payload. Generate a new key for a new booking.",
          })
        );
      }

      if (claim.kind === "in-flight") {
        yield* Effect.annotateCurrentSpan("outcome", "in-flight-joined");
        const resolved = yield* claim.waitForOutcome;
        if (resolved.state === "succeeded" && resolved.crmRecord) {
          return {
            status: "replayed",
            replayed: true,
            requestId: resolved.requestId,
            idempotencyKey,
            keySource: resolved.keySource,
            intentFingerprint,
            ledgerState: resolved.state,
            traceId: traceId ?? resolved.traceId,
            crmRecord: resolved.crmRecord,
          };
        }
        if (resolved.state === "outcome-unknown") {
          return yield* Effect.fail(
            new OutcomeUnknownError({
              code: ErrorCatalog.OutcomeUnknownError.code,
              httpStatus: ErrorCatalog.OutcomeUnknownError.httpStatus,
              idempotencyKey,
              requestId: resolved.requestId,
              reconciliationToken: resolved.reconciliationToken ?? "rec_pending",
              reconcileEndpoint: `/api/reconcile/${encodeURIComponent(idempotencyKey)}`,
              message:
                "Original dispatch outcome is unknown. Call the reconcile endpoint before submitting a new request.",
            })
          );
        }
        return yield* Effect.fail(
          new OutcomeUnknownError({
            code: ErrorCatalog.OutcomeUnknownError.code,
            httpStatus: ErrorCatalog.OutcomeUnknownError.httpStatus,
            idempotencyKey,
            requestId: resolved.requestId,
            reconciliationToken: resolved.reconciliationToken ?? "rec_pending",
            reconcileEndpoint: `/api/reconcile/${encodeURIComponent(idempotencyKey)}`,
            message: resolved.errorMessage ?? "Concurrent dispatch did not complete cleanly.",
          })
        );
      }

      if (claim.kind === "replay") {
        yield* Effect.annotateCurrentSpan("outcome", "replayed");
        if (claim.record.state === "succeeded" && claim.record.crmRecord) {
          return {
            status: "replayed",
            replayed: true,
            requestId: claim.record.requestId,
            idempotencyKey,
            keySource: claim.record.keySource,
            intentFingerprint,
            ledgerState: claim.record.state,
            traceId: traceId ?? claim.record.traceId,
            crmRecord: claim.record.crmRecord,
          };
        }

        // Never blindly re-dispatch an outcome-unknown record.
        return yield* Effect.fail(
          new OutcomeUnknownError({
            code: ErrorCatalog.OutcomeUnknownError.code,
            httpStatus: ErrorCatalog.OutcomeUnknownError.httpStatus,
            idempotencyKey,
            requestId: claim.record.requestId,
            reconciliationToken: claim.record.reconciliationToken ?? "rec_pending",
            reconcileEndpoint: `/api/reconcile/${encodeURIComponent(idempotencyKey)}`,
            message:
              "Previous dispatch for this key is in outcome-unknown state. Call reconcile instead of re-dispatching.",
          })
        );
      }

      // 4. We hold the unique claim. Dispatch at most once (with bounded retries on clean 5xx).
      const dispatchOutcome = yield* crm
        .createBooking({
          tenantId: caller.tenantId,
          requestId,
          idempotencyKey,
          payload: input,
        })
        .pipe(
          Effect.tapError((err) => {
            if (err._tag === "OutcomeUnknownError") {
              return ledger
                .markOutcomeUnknown({
                  scopeKey,
                  reconciliationToken: err.reconciliationToken,
                  errorMessage: err.message,
                  attemptCount: claim.record.attemptCount,
                })
                .pipe(Effect.ignore);
            }
            return ledger
              .markFailed({
                scopeKey,
                errorCode: err.code,
                errorMessage: err.message,
                attemptCount: err.attempts,
              })
              .pipe(Effect.ignore);
          })
        );

      const finalized = yield* ledger.markSucceeded({
        scopeKey,
        crmRecord: dispatchOutcome.record,
        attemptCount: dispatchOutcome.attempts,
      });

      yield* Effect.annotateCurrentSpan("outcome", "created");
      yield* Effect.annotateCurrentSpan("crmRecordId", dispatchOutcome.record.crmRecordId);

      return {
        status: "created",
        replayed: false,
        requestId,
        idempotencyKey,
        keySource,
        intentFingerprint,
        ledgerState: finalized.state,
        traceId,
        crmRecord: dispatchOutcome.record,
      };
    });

    const reconcile = Effect.fn("BookingConductor.reconcile")(function* (
      rawKey: string
    ): Effect.fn.Return<ReconciliationResult, BookingConductorError> {
      const idempotencyKey = IdempotencyKey.make(rawKey.trim());
      yield* Effect.annotateCurrentSpan("idempotencyKey", idempotencyKey);

      const maybeRecord = yield* ledger.findByKey(idempotencyKey);
      if (Option.isNone(maybeRecord)) {
        return yield* Effect.fail(
          new ReconcileNotFoundError({
            code: ErrorCatalog.ReconcileNotFoundError.code,
            httpStatus: ErrorCatalog.ReconcileNotFoundError.httpStatus,
            idempotencyKey,
            message: `No ledger entry found for idempotency key ${idempotencyKey}.`,
          })
        );
      }

      const existing = maybeRecord.value;
      if (existing.state === "succeeded" && existing.crmRecord) {
        return {
          status: "already-succeeded",
          idempotencyKey,
          ledgerState: "succeeded",
          crmRecord: existing.crmRecord,
          message: "Ledger record is already finalized as succeeded.",
        };
      }

      const crmFound = yield* crm.lookupByIdempotencyKey(idempotencyKey);
      if (Option.isSome(crmFound)) {
        const reconciled = yield* ledger.markSucceeded({
          scopeKey: existing.scopeKey,
          crmRecord: crmFound.value,
          attemptCount: existing.attemptCount,
          detail: `Reconciled against CRM record ${crmFound.value.crmRecordId} with zero duplicate creation`,
        });

        return {
          status: "reconciled",
          idempotencyKey,
          ledgerState: reconciled.state,
          crmRecord: crmFound.value,
          message:
            "Found existing CRM record by idempotency key and reconciled ledger to succeeded without re-dispatching.",
        };
      }

      return {
        status: "not-found-in-crm",
        idempotencyKey,
        ledgerState: existing.state,
        message:
          "No matching record exists in downstream CRM. Do not reset this claim automatically; issue a new key if you want to submit again.",
      };
    });

    return { submit, reconcile };
  });

  static readonly layer = Layer.effect(this, this.make);
}
