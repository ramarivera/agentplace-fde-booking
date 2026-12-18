import { Context, Effect, Layer, Option, Schedule } from "effect";
import {
  type BookingSubmissionInput,
  type ChaosConfig,
  type CrmBookingRecord,
  type IdempotencyKey,
  type RequestId,
  type TenantId,
} from "../domain/contracts.ts";
import {
  DownstreamUnavailableError,
  ErrorCatalog,
  OutcomeUnknownError,
  attachPrivateCause,
} from "../domain/errors.ts";

export interface CreateCrmBookingParams {
  readonly tenantId: TenantId;
  readonly requestId: RequestId;
  readonly idempotencyKey: IdempotencyKey;
  readonly payload: BookingSubmissionInput;
}

export interface CrmDispatchResult {
  readonly record: CrmBookingRecord;
  readonly attempts: number;
}

export interface CrmStatusSnapshot {
  readonly records: readonly CrmBookingRecord[];
  readonly postInvocations: number;
  readonly chaos: ChaosConfig;
}

export interface DownstreamCrmClientShape {
  readonly createBooking: (
    params: CreateCrmBookingParams
  ) => Effect.Effect<CrmDispatchResult, DownstreamUnavailableError | OutcomeUnknownError>;
  readonly lookupByIdempotencyKey: (
    idempotencyKey: IdempotencyKey
  ) => Effect.Effect<Option.Option<CrmBookingRecord>, DownstreamUnavailableError>;
  readonly getSnapshot: () => Effect.Effect<CrmStatusSnapshot, DownstreamUnavailableError>;
  readonly setChaos: (patch: Partial<ChaosConfig>) => Effect.Effect<ChaosConfig, DownstreamUnavailableError>;
}

export interface DownstreamCrmHttpConfig {
  readonly baseUrl: string;
  readonly fetchFn?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
}

export class DownstreamCrmClient extends Context.Service<
  DownstreamCrmClient,
  DownstreamCrmClientShape
>()("DownstreamCrmClient") {
  static makeHttpLayer(config: DownstreamCrmHttpConfig): Layer.Layer<DownstreamCrmClient> {
    const doFetch = config.fetchFn ?? ((input, init) => fetch(input, init));
    const baseUrl = config.baseUrl.replace(/\/$/, "");
    const maxRetries = config.maxRetries ?? 2;
    const baseDelayMs = config.baseDelayMs ?? 30;

    return Layer.succeed(DownstreamCrmClient, {
      createBooking: Effect.fn("DownstreamCrmClient.createBooking")(function* (
        params: CreateCrmBookingParams
      ) {
        yield* Effect.annotateCurrentSpan("idempotencyKey", params.idempotencyKey);
        yield* Effect.annotateCurrentSpan("serviceSlug", params.payload.serviceSlug);

        let attempts = 0;

        const singleAttempt = Effect.fn("DownstreamCrmClient.httpPost")(function* () {
          attempts += 1;
          yield* Effect.annotateCurrentSpan("attempt", attempts);

          const response = yield* Effect.tryPromise({
            try: () =>
              doFetch(`${baseUrl}/crm/requests`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-idempotency-key": params.idempotencyKey,
                  "x-tenant-id": params.tenantId,
                  "x-request-id": params.requestId,
                },
                body: JSON.stringify(params.payload),
              }),
            catch: (cause) =>
              attachPrivateCause(
                new DownstreamUnavailableError({
                  code: ErrorCatalog.DownstreamUnavailableError.code,
                  httpStatus: ErrorCatalog.DownstreamUnavailableError.httpStatus,
                  attempts,
                  retryable: true,
                  message: "Could not reach downstream CRM service.",
                }),
                cause
              ),
          });

          // 502 with x-ambiguous-outcome header simulates a mid-flight drop after CRM accepted.
          // Per Conductor Law rule 5, never blindly retry ambiguous writes: transition to outcome-unknown.
          if (response.status === 502 && response.headers.get("x-ambiguous-outcome") === "true") {
            const reconciliationToken = `rec_${crypto.randomUUID().slice(0, 12)}`;
            return yield* Effect.fail(
              new OutcomeUnknownError({
                code: ErrorCatalog.OutcomeUnknownError.code,
                httpStatus: ErrorCatalog.OutcomeUnknownError.httpStatus,
                idempotencyKey: params.idempotencyKey,
                requestId: params.requestId,
                reconciliationToken,
                reconcileEndpoint: `/api/reconcile/${encodeURIComponent(params.idempotencyKey)}`,
                message:
                  "Connection dropped after downstream dispatch. Record marked outcome-unknown; call reconcile instead of re-submitting.",
              })
            );
          }

          if (response.status >= 500 || response.status === 429) {
            const bodyText = yield* Effect.tryPromise({
              try: () => response.text(),
              catch: () => "",
            }).pipe(Effect.catch(() => Effect.succeed("")));

            return yield* Effect.fail(
              new DownstreamUnavailableError({
                code: ErrorCatalog.DownstreamUnavailableError.code,
                httpStatus: ErrorCatalog.DownstreamUnavailableError.httpStatus,
                attempts,
                upstreamStatus: response.status,
                retryable: true,
                message: bodyText
                  ? `Downstream CRM returned ${response.status}: ${bodyText.slice(0, 160)}`
                  : `Downstream CRM returned HTTP ${response.status}.`,
              })
            );
          }

          if (!response.ok) {
            return yield* Effect.fail(
              new DownstreamUnavailableError({
                code: ErrorCatalog.DownstreamUnavailableError.code,
                httpStatus: ErrorCatalog.DownstreamUnavailableError.httpStatus,
                attempts,
                upstreamStatus: response.status,
                retryable: false,
                message: `Downstream CRM rejected request with HTTP ${response.status}.`,
              })
            );
          }

          const body = yield* Effect.tryPromise({
            try: () => response.json() as Promise<{ record: CrmBookingRecord }>,
            catch: (cause) =>
              attachPrivateCause(
                new DownstreamUnavailableError({
                  code: ErrorCatalog.DownstreamUnavailableError.code,
                  httpStatus: ErrorCatalog.DownstreamUnavailableError.httpStatus,
                  attempts,
                  upstreamStatus: response.status,
                  retryable: false,
                  message: "Downstream CRM returned invalid JSON response.",
                }),
                cause
              ),
          });

          return { record: body.record, attempts };
        });

        // Bounded exponential backoff ONLY for retryable DownstreamUnavailableError.
        // OutcomeUnknownError is NEVER retried automatically.
        const retrySchedule = Schedule.exponential(`${baseDelayMs} millis`);

        return yield* singleAttempt().pipe(
          Effect.retry({
            times: maxRetries,
            schedule: retrySchedule,
            while: (err) => err._tag === "DownstreamUnavailableError" && err.retryable,
          })
        );
      }),

      lookupByIdempotencyKey: Effect.fn("DownstreamCrmClient.lookupByIdempotencyKey")(
        function* (idempotencyKey: IdempotencyKey) {
          yield* Effect.annotateCurrentSpan("idempotencyKey", idempotencyKey);
          const response = yield* Effect.tryPromise({
            try: () =>
              doFetch(`${baseUrl}/crm/requests/by-key/${encodeURIComponent(idempotencyKey)}`, {
                method: "GET",
              }),
            catch: (cause) =>
              attachPrivateCause(
                new DownstreamUnavailableError({
                  code: ErrorCatalog.DownstreamUnavailableError.code,
                  httpStatus: ErrorCatalog.DownstreamUnavailableError.httpStatus,
                  attempts: 1,
                  retryable: true,
                  message: "Downstream CRM unavailable during reconciliation lookup.",
                }),
                cause
              ),
          });

          if (response.status === 404) {
            return Option.none<CrmBookingRecord>();
          }
          if (!response.ok) {
            return yield* Effect.fail(
              new DownstreamUnavailableError({
                code: ErrorCatalog.DownstreamUnavailableError.code,
                httpStatus: ErrorCatalog.DownstreamUnavailableError.httpStatus,
                attempts: 1,
                upstreamStatus: response.status,
                retryable: response.status >= 500,
                message: `CRM reconciliation lookup returned HTTP ${response.status}.`,
              })
            );
          }

          const data = yield* Effect.tryPromise({
            try: () => response.json() as Promise<{ record: CrmBookingRecord }>,
            catch: (cause) =>
              attachPrivateCause(
                new DownstreamUnavailableError({
                  code: ErrorCatalog.DownstreamUnavailableError.code,
                  httpStatus: ErrorCatalog.DownstreamUnavailableError.httpStatus,
                  attempts: 1,
                  retryable: false,
                  message: "Invalid JSON from CRM reconciliation lookup.",
                }),
                cause
              ),
          });

          return Option.some(data.record);
        }
      ),

      getSnapshot: Effect.fn("DownstreamCrmClient.getSnapshot")(function* () {
        const response = yield* Effect.tryPromise({
          try: () => doFetch(`${baseUrl}/crm/requests`, { method: "GET" }),
          catch: (cause) =>
            attachPrivateCause(
              new DownstreamUnavailableError({
                code: ErrorCatalog.DownstreamUnavailableError.code,
                httpStatus: ErrorCatalog.DownstreamUnavailableError.httpStatus,
                attempts: 1,
                retryable: true,
                message: "Could not read CRM status snapshot.",
              }),
              cause
            ),
        });
        const data = yield* Effect.tryPromise({
          try: () => response.json() as Promise<CrmStatusSnapshot>,
          catch: (cause) =>
            attachPrivateCause(
              new DownstreamUnavailableError({
                code: ErrorCatalog.DownstreamUnavailableError.code,
                httpStatus: ErrorCatalog.DownstreamUnavailableError.httpStatus,
                attempts: 1,
                retryable: false,
                message: "Invalid JSON from CRM snapshot endpoint.",
              }),
              cause
            ),
        });
        return data;
      }),

      setChaos: Effect.fn("DownstreamCrmClient.setChaos")(function* (
        patch: Partial<ChaosConfig>
      ) {
        const response = yield* Effect.tryPromise({
          try: () =>
            doFetch(`${baseUrl}/crm/chaos`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(patch),
            }),
          catch: (cause) =>
            attachPrivateCause(
              new DownstreamUnavailableError({
                code: ErrorCatalog.DownstreamUnavailableError.code,
                httpStatus: ErrorCatalog.DownstreamUnavailableError.httpStatus,
                attempts: 1,
                retryable: false,
                message: "Could not update CRM chaos switches.",
              }),
              cause
            ),
        });
        const data = yield* Effect.tryPromise({
          try: () => response.json() as Promise<{ chaos: ChaosConfig }>,
          catch: (cause) =>
            attachPrivateCause(
              new DownstreamUnavailableError({
                code: ErrorCatalog.DownstreamUnavailableError.code,
                httpStatus: ErrorCatalog.DownstreamUnavailableError.httpStatus,
                attempts: 1,
                retryable: false,
                message: "Invalid JSON from CRM chaos endpoint.",
              }),
              cause
            ),
        });
        return data.chaos;
      }),
    });
  }
}
