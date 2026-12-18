import { Context, Deferred, Effect, Layer, Option, Ref } from "effect";
import {
  type BookingSubmissionInput,
  type CrmBookingRecord,
  type IdempotencyKey,
  type IntentFingerprint,
  type KeySource,
  type LedgerRecord,
  type RequestId,
  type TenantId,
} from "../domain/contracts.ts";
import {
  ErrorCatalog,
  LedgerPersistenceError,
  attachPrivateCause,
} from "../domain/errors.ts";

export interface ClaimParams {
  readonly scopeKey: string;
  readonly tenantId: TenantId;
  readonly callerId: string;
  readonly idempotencyKey: IdempotencyKey;
  readonly keySource: KeySource;
  readonly intentFingerprint: IntentFingerprint;
  readonly requestId: RequestId;
  readonly request: BookingSubmissionInput;
  readonly traceId?: string;
}

export type ClaimResult =
  | { readonly kind: "claimed"; readonly record: LedgerRecord }
  | { readonly kind: "replay"; readonly record: LedgerRecord }
  | { readonly kind: "in-flight"; readonly record: LedgerRecord; readonly waitForOutcome: Effect.Effect<LedgerRecord, LedgerPersistenceError> }
  | { readonly kind: "conflict"; readonly existing: LedgerRecord };

export interface LedgerMetrics {
  readonly totalRecords: number;
  readonly succeededCount: number;
  readonly failedCount: number;
  readonly outcomeUnknownCount: number;
  readonly claimedCount: number;
  readonly totalReplays: number;
  readonly conflictsBlocked: number;
}

export interface IdempotencyLedgerShape {
  readonly claimOrGet: (params: ClaimParams) => Effect.Effect<ClaimResult, LedgerPersistenceError>;
  readonly markSucceeded: (params: {
    readonly scopeKey: string;
    readonly crmRecord: CrmBookingRecord;
    readonly attemptCount: number;
    readonly detail?: string;
  }) => Effect.Effect<LedgerRecord, LedgerPersistenceError>;
  readonly markFailed: (params: {
    readonly scopeKey: string;
    readonly errorCode: string;
    readonly errorMessage: string;
    readonly attemptCount: number;
  }) => Effect.Effect<LedgerRecord, LedgerPersistenceError>;
  readonly markOutcomeUnknown: (params: {
    readonly scopeKey: string;
    readonly reconciliationToken: string;
    readonly errorMessage: string;
    readonly attemptCount: number;
  }) => Effect.Effect<LedgerRecord, LedgerPersistenceError>;
  readonly recordConflict: () => Effect.Effect<void>;
  readonly findByKey: (idempotencyKey: string) => Effect.Effect<Option.Option<LedgerRecord>, LedgerPersistenceError>;
  readonly listRecent: (limit?: number) => Effect.Effect<readonly LedgerRecord[], LedgerPersistenceError>;
  readonly getMetrics: () => Effect.Effect<LedgerMetrics, LedgerPersistenceError>;
  readonly reset: () => Effect.Effect<void>;
}

interface InMemoryState {
  readonly records: Map<string, LedgerRecord>;
  readonly inFlight: Map<string, Deferred.Deferred<LedgerRecord>>;
  readonly conflictsBlocked: number;
}

export class IdempotencyLedger extends Context.Service<
  IdempotencyLedger,
  IdempotencyLedgerShape
>()("IdempotencyLedger") {
  static readonly inMemoryLayer: Layer.Layer<IdempotencyLedger> = Layer.effect(
    IdempotencyLedger,
    Effect.gen(function* () {
      const stateRef = yield* Ref.make<InMemoryState>({
        records: new Map(),
        inFlight: new Map(),
        conflictsBlocked: 0,
      });

      const resolveWaiters = (scopeKey: string, record: LedgerRecord) =>
        Effect.gen(function* () {
          const state = yield* Ref.get(stateRef);
          const deferred = state.inFlight.get(scopeKey);
          if (deferred) {
            state.inFlight.delete(scopeKey);
            yield* Deferred.succeed(deferred, record);
          }
        });

      const claimOrGet = Effect.fn("IdempotencyLedger.claimOrGet")(function* (
        params: ClaimParams
      ) {
        yield* Effect.annotateCurrentSpan("idempotencyKey", params.idempotencyKey);
        const now = new Date().toISOString();
        const freshDeferred = yield* Deferred.make<LedgerRecord>();

        const outcome = yield* Ref.modify(stateRef, (state): [ClaimResult, InMemoryState] => {
          const existing = state.records.get(params.scopeKey);
          if (existing) {
            if (existing.intentFingerprint !== params.intentFingerprint) {
              return [
                { kind: "conflict", existing },
                { ...state, conflictsBlocked: state.conflictsBlocked + 1 },
              ];
            }

            // If a prior attempt failed cleanly before downstream acceptance (503/offline),
            // allow a fresh claim on retry so the customer can recover once CRM is back.
            if (existing.state === "failed") {
              const reclaimed: LedgerRecord = {
                ...existing,
                state: "claimed",
                requestId: params.requestId,
                traceId: params.traceId,
                attemptCount: existing.attemptCount + 1,
                updatedAt: now,
                transitions: [
                  ...existing.transitions,
                  {
                    from: "failed",
                    to: "claimed",
                    at: now,
                    detail: "Re-claimed after clean downstream unavailability",
                  },
                ],
              };
              const nextRecords = new Map(state.records);
              nextRecords.set(params.scopeKey, reclaimed);
              const nextInFlight = new Map(state.inFlight);
              nextInFlight.set(params.scopeKey, freshDeferred);
              return [
                { kind: "claimed", record: reclaimed },
                { ...state, records: nextRecords, inFlight: nextInFlight },
              ];
            }

            if (existing.state === "claimed") {
              const waiter = state.inFlight.get(params.scopeKey);
              if (waiter) {
                const updated: LedgerRecord = {
                  ...existing,
                  replayCount: existing.replayCount + 1,
                  updatedAt: now,
                };
                const nextRecords = new Map(state.records);
                nextRecords.set(params.scopeKey, updated);
                return [
                  {
                    kind: "in-flight",
                    record: updated,
                    waitForOutcome: Deferred.await(waiter),
                  },
                  { ...state, records: nextRecords },
                ];
              }
            }

            const replayed: LedgerRecord = {
              ...existing,
              replayCount: existing.replayCount + 1,
              updatedAt: now,
            };
            const nextRecords = new Map(state.records);
            nextRecords.set(params.scopeKey, replayed);
            return [{ kind: "replay", record: replayed }, { ...state, records: nextRecords }];
          }

          const record: LedgerRecord = {
            scopeKey: params.scopeKey,
            tenantId: params.tenantId,
            callerId: params.callerId,
            idempotencyKey: params.idempotencyKey,
            keySource: params.keySource,
            capability: "booking.submit",
            intentFingerprint: params.intentFingerprint,
            state: "claimed",
            requestId: params.requestId,
            request: params.request,
            attemptCount: 1,
            replayCount: 0,
            traceId: params.traceId,
            transitions: [
              {
                from: "admitted",
                to: "claimed",
                at: now,
                detail: `Atomically claimed key (${params.keySource})`,
              },
            ],
            createdAt: now,
            updatedAt: now,
          };

          const nextRecords = new Map(state.records);
          nextRecords.set(params.scopeKey, record);
          const nextInFlight = new Map(state.inFlight);
          nextInFlight.set(params.scopeKey, freshDeferred);

          return [
            { kind: "claimed", record },
            { ...state, records: nextRecords, inFlight: nextInFlight },
          ];
        });

        return outcome;
      });

      const markSucceeded = Effect.fn("IdempotencyLedger.markSucceeded")(function* (params: {
        readonly scopeKey: string;
        readonly crmRecord: CrmBookingRecord;
        readonly attemptCount: number;
        readonly detail?: string;
      }) {
        const now = new Date().toISOString();
        const updated = yield* Ref.modify(stateRef, (state): [LedgerRecord | undefined, InMemoryState] => {
          const existing = state.records.get(params.scopeKey);
          if (!existing) return [undefined, state];
          const next: LedgerRecord = {
            ...existing,
            state: "succeeded" as const,
            crmRecord: params.crmRecord,
            attemptCount: Math.max(existing.attemptCount, params.attemptCount),
            errorCode: undefined,
            errorMessage: undefined,
            updatedAt: now,
            transitions: [
              ...existing.transitions,
              {
                from: existing.state,
                to: "succeeded",
                at: now,
                detail: params.detail ?? `CRM created record ${params.crmRecord.crmRecordId}`,
              },
            ],
          };
          const nextRecords = new Map(state.records);
          nextRecords.set(params.scopeKey, next);
          return [next, { ...state, records: nextRecords }];
        });

        if (!updated) {
          return yield* Effect.fail(
            new LedgerPersistenceError({
              code: ErrorCatalog.LedgerPersistenceError.code,
              httpStatus: ErrorCatalog.LedgerPersistenceError.httpStatus,
              operation: "markSucceeded",
              message: `Ledger record not found for scopeKey ${params.scopeKey}`,
            })
          );
        }

        yield* resolveWaiters(params.scopeKey, updated);
        return updated;
      });

      const markFailed = Effect.fn("IdempotencyLedger.markFailed")(function* (params: {
        readonly scopeKey: string;
        readonly errorCode: string;
        readonly errorMessage: string;
        readonly attemptCount: number;
      }) {
        const now = new Date().toISOString();
        const updated = yield* Ref.modify(stateRef, (state): [LedgerRecord | undefined, InMemoryState] => {
          const existing = state.records.get(params.scopeKey);
          if (!existing) return [undefined, state];
          const next: LedgerRecord = {
            ...existing,
            state: "failed" as const,
            errorCode: params.errorCode,
            errorMessage: params.errorMessage,
            attemptCount: Math.max(existing.attemptCount, params.attemptCount),
            updatedAt: now,
            transitions: [
              ...existing.transitions,
              {
                from: existing.state,
                to: "failed",
                at: now,
                detail: `Downstream unavailable after ${params.attemptCount} attempts (${params.errorCode})`,
              },
            ],
          };
          const nextRecords = new Map(state.records);
          nextRecords.set(params.scopeKey, next);
          return [next, { ...state, records: nextRecords }];
        });

        if (!updated) {
          return yield* Effect.fail(
            new LedgerPersistenceError({
              code: ErrorCatalog.LedgerPersistenceError.code,
              httpStatus: ErrorCatalog.LedgerPersistenceError.httpStatus,
              operation: "markFailed",
              message: `Ledger record not found for scopeKey ${params.scopeKey}`,
            })
          );
        }

        yield* resolveWaiters(params.scopeKey, updated);
        return updated;
      });

      const markOutcomeUnknown = Effect.fn("IdempotencyLedger.markOutcomeUnknown")(function* (params: {
        readonly scopeKey: string;
        readonly reconciliationToken: string;
        readonly errorMessage: string;
        readonly attemptCount: number;
      }) {
        const now = new Date().toISOString();
        const updated = yield* Ref.modify(stateRef, (state): [LedgerRecord | undefined, InMemoryState] => {
          const existing = state.records.get(params.scopeKey);
          if (!existing) return [undefined, state];
          const next: LedgerRecord = {
            ...existing,
            state: "outcome-unknown" as const,
            reconciliationToken: params.reconciliationToken,
            errorCode: ErrorCatalog.OutcomeUnknownError.code,
            errorMessage: params.errorMessage,
            attemptCount: Math.max(existing.attemptCount, params.attemptCount),
            updatedAt: now,
            transitions: [
              ...existing.transitions,
              {
                from: existing.state,
                to: "outcome-unknown",
                at: now,
                detail: "Interrupted after dispatch; awaiting reconciliation",
              },
            ],
          };
          const nextRecords = new Map(state.records);
          nextRecords.set(params.scopeKey, next);
          return [next, { ...state, records: nextRecords }];
        });

        if (!updated) {
          return yield* Effect.fail(
            new LedgerPersistenceError({
              code: ErrorCatalog.LedgerPersistenceError.code,
              httpStatus: ErrorCatalog.LedgerPersistenceError.httpStatus,
              operation: "markOutcomeUnknown",
              message: `Ledger record not found for scopeKey ${params.scopeKey}`,
            })
          );
        }

        yield* resolveWaiters(params.scopeKey, updated);
        return updated;
      });

      const recordConflict = () =>
        Ref.update(stateRef, (s) => ({ ...s, conflictsBlocked: s.conflictsBlocked + 1 }));

      const findByKey = Effect.fn("IdempotencyLedger.findByKey")(function* (
        idempotencyKey: string
      ) {
        const state = yield* Ref.get(stateRef);
        for (const rec of state.records.values()) {
          if (rec.idempotencyKey === idempotencyKey) {
            return Option.some(rec);
          }
        }
        return Option.none<LedgerRecord>();
      });

      const listRecent = Effect.fn("IdempotencyLedger.listRecent")(function* (limit = 50) {
        const state = yield* Ref.get(stateRef);
        return Array.from(state.records.values())
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, limit);
      });

      const getMetrics = Effect.fn("IdempotencyLedger.getMetrics")(function* () {
        const state = yield* Ref.get(stateRef);
        let succeededCount = 0;
        let failedCount = 0;
        let outcomeUnknownCount = 0;
        let claimedCount = 0;
        let totalReplays = 0;
        for (const rec of state.records.values()) {
          totalReplays += rec.replayCount;
          if (rec.state === "succeeded") succeededCount++;
          else if (rec.state === "failed") failedCount++;
          else if (rec.state === "outcome-unknown") outcomeUnknownCount++;
          else claimedCount++;
        }
        return {
          totalRecords: state.records.size,
          succeededCount,
          failedCount,
          outcomeUnknownCount,
          claimedCount,
          totalReplays,
          conflictsBlocked: state.conflictsBlocked,
        };
      });

      const reset = () =>
        Ref.set(stateRef, {
          records: new Map(),
          inFlight: new Map(),
          conflictsBlocked: 0,
        });

      return {
        claimOrGet,
        markSucceeded,
        markFailed,
        markOutcomeUnknown,
        recordConflict,
        findByKey,
        listRecent,
        getMetrics,
        reset,
      };
    })
  );

  /**
   * Durable Cloudflare D1 SQLite adapter for production Workers deployments.
   * Uses INSERT OR IGNORE for atomic pre-dispatch claims.
   */
  static makeD1Layer(db: D1Database): Layer.Layer<IdempotencyLedger> {
    const parseRow = (row: Record<string, unknown>): LedgerRecord => ({
      scopeKey: String(row.scope_key),
      tenantId: String(row.tenant_id) as TenantId,
      callerId: String(row.caller_id),
      idempotencyKey: String(row.idempotency_key) as IdempotencyKey,
      keySource: (String(row.key_source) === "header" ? "header" : "deterministic-fallback"),
      capability: "booking.submit",
      intentFingerprint: String(row.intent_fingerprint) as IntentFingerprint,
      state: String(row.state) as LedgerRecord["state"],
      requestId: String(row.request_id) as RequestId,
      request: JSON.parse(String(row.request_json)) as BookingSubmissionInput,
      crmRecord: row.response_json ? (JSON.parse(String(row.response_json)) as CrmBookingRecord) : undefined,
      errorCode: row.error_code ? String(row.error_code) : undefined,
      errorMessage: row.error_message ? String(row.error_message) : undefined,
      reconciliationToken: row.reconciliation_token ? String(row.reconciliation_token) : undefined,
      attemptCount: Number(row.attempt_count ?? 1),
      replayCount: Number(row.replay_count ?? 0),
      traceId: row.trace_id ? String(row.trace_id) : undefined,
      transitions: row.transitions_json ? (JSON.parse(String(row.transitions_json)) as LedgerRecord["transitions"]) : [],
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    });

    const wrapDb = <A>(operation: string, fn: () => Promise<A>) =>
      Effect.tryPromise({
        try: fn,
        catch: (cause) =>
          attachPrivateCause(
            new LedgerPersistenceError({
              code: ErrorCatalog.LedgerPersistenceError.code,
              httpStatus: ErrorCatalog.LedgerPersistenceError.httpStatus,
              operation,
              message: `D1 ledger operation ${operation} failed`,
            }),
            cause
          ),
      });

    return Layer.succeed(IdempotencyLedger, {
      claimOrGet: Effect.fn("IdempotencyLedger.claimOrGet")(function* (params: ClaimParams) {
        const now = new Date().toISOString();
        const transitions = [
          {
            from: "admitted" as const,
            to: "claimed" as const,
            at: now,
            detail: `Atomically claimed key in D1 (${params.keySource})`,
          },
        ];

        const insertResult = yield* wrapDb("claimOrGet.insert", () =>
          db
            .prepare(
              `INSERT OR IGNORE INTO idempotency_records
               (scope_key, tenant_id, caller_id, idempotency_key, key_source, capability,
                intent_fingerprint, state, request_id, request_json, attempt_count, replay_count,
                trace_id, transitions_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?, 1, 0, ?, ?, ?, ?)`
            )
            .bind(
              params.scopeKey,
              params.tenantId,
              params.callerId,
              params.idempotencyKey,
              params.keySource,
              "booking.submit",
              params.intentFingerprint,
              params.requestId,
              JSON.stringify(params.request),
              params.traceId ?? null,
              JSON.stringify(transitions),
              now,
              now
            )
            .run()
        );

        const row = yield* wrapDb("claimOrGet.select", () =>
          db
            .prepare("SELECT * FROM idempotency_records WHERE scope_key = ?")
            .bind(params.scopeKey)
            .first<Record<string, unknown>>()
        );

        if (!row) {
          return yield* Effect.fail(
            new LedgerPersistenceError({
              code: ErrorCatalog.LedgerPersistenceError.code,
              httpStatus: ErrorCatalog.LedgerPersistenceError.httpStatus,
              operation: "claimOrGet",
              message: "Inserted D1 ledger row could not be read back",
            })
          );
        }

        const record = parseRow(row);
        if ((insertResult.meta.changes ?? 0) > 0) {
          return { kind: "claimed", record } as const;
        }
        if (record.intentFingerprint !== params.intentFingerprint) {
          return { kind: "conflict", existing: record } as const;
        }

        yield* wrapDb("claimOrGet.bumpReplay", () =>
          db
            .prepare("UPDATE idempotency_records SET replay_count = replay_count + 1, updated_at = ? WHERE scope_key = ?")
            .bind(now, params.scopeKey)
            .run()
        );

        return {
          kind: "replay",
          record: { ...record, replayCount: record.replayCount + 1, updatedAt: now },
        } as const;
      }),

      markSucceeded: Effect.fn("IdempotencyLedger.markSucceeded")(function* (params) {
        const now = new Date().toISOString();
        const existingRow = yield* wrapDb("markSucceeded.select", () =>
          db
            .prepare("SELECT * FROM idempotency_records WHERE scope_key = ?")
            .bind(params.scopeKey)
            .first<Record<string, unknown>>()
        );
        if (!existingRow) {
          return yield* Effect.fail(
            new LedgerPersistenceError({
              code: ErrorCatalog.LedgerPersistenceError.code,
              httpStatus: ErrorCatalog.LedgerPersistenceError.httpStatus,
              operation: "markSucceeded",
              message: "Ledger row not found",
            })
          );
        }
        const existing = parseRow(existingRow);
        const transitions = [
          ...existing.transitions,
          {
            from: existing.state,
            to: "succeeded" as const,
            at: now,
            detail: params.detail ?? `CRM created record ${params.crmRecord.crmRecordId}`,
          },
        ];
        yield* wrapDb("markSucceeded.update", () =>
          db
            .prepare(
              `UPDATE idempotency_records
               SET state = 'succeeded', crm_record_id = ?, response_json = ?,
                   error_code = NULL, error_message = NULL, attempt_count = ?,
                   transitions_json = ?, updated_at = ?
               WHERE scope_key = ?`
            )
            .bind(
              params.crmRecord.crmRecordId,
              JSON.stringify(params.crmRecord),
              Math.max(existing.attemptCount, params.attemptCount),
              JSON.stringify(transitions),
              now,
              params.scopeKey
            )
            .run()
        );
        return {
          ...existing,
          state: "succeeded" as const,
          crmRecord: params.crmRecord,
          attemptCount: Math.max(existing.attemptCount, params.attemptCount),
          transitions,
          updatedAt: now,
        };
      }),

      markFailed: Effect.fn("IdempotencyLedger.markFailed")(function* (params) {
        const now = new Date().toISOString();
        const existingRow = yield* wrapDb("markFailed.select", () =>
          db
            .prepare("SELECT * FROM idempotency_records WHERE scope_key = ?")
            .bind(params.scopeKey)
            .first<Record<string, unknown>>()
        );
        if (!existingRow) {
          return yield* Effect.fail(
            new LedgerPersistenceError({
              code: ErrorCatalog.LedgerPersistenceError.code,
              httpStatus: ErrorCatalog.LedgerPersistenceError.httpStatus,
              operation: "markFailed",
              message: "Ledger row not found",
            })
          );
        }
        const existing = parseRow(existingRow);
        const transitions = [
          ...existing.transitions,
          {
            from: existing.state,
            to: "failed" as const,
            at: now,
            detail: `Downstream unavailable (${params.errorCode})`,
          },
        ];
        yield* wrapDb("markFailed.update", () =>
          db
            .prepare(
              `UPDATE idempotency_records
               SET state = 'failed', error_code = ?, error_message = ?,
                   attempt_count = ?, transitions_json = ?, updated_at = ?
               WHERE scope_key = ?`
            )
            .bind(
              params.errorCode,
              params.errorMessage,
              Math.max(existing.attemptCount, params.attemptCount),
              JSON.stringify(transitions),
              now,
              params.scopeKey
            )
            .run()
        );
        return {
          ...existing,
          state: "failed" as const,
          errorCode: params.errorCode,
          errorMessage: params.errorMessage,
          attemptCount: Math.max(existing.attemptCount, params.attemptCount),
          transitions,
          updatedAt: now,
        };
      }),

      markOutcomeUnknown: Effect.fn("IdempotencyLedger.markOutcomeUnknown")(function* (params) {
        const now = new Date().toISOString();
        const existingRow = yield* wrapDb("markOutcomeUnknown.select", () =>
          db
            .prepare("SELECT * FROM idempotency_records WHERE scope_key = ?")
            .bind(params.scopeKey)
            .first<Record<string, unknown>>()
        );
        if (!existingRow) {
          return yield* Effect.fail(
            new LedgerPersistenceError({
              code: ErrorCatalog.LedgerPersistenceError.code,
              httpStatus: ErrorCatalog.LedgerPersistenceError.httpStatus,
              operation: "markOutcomeUnknown",
              message: "Ledger row not found",
            })
          );
        }
        const existing = parseRow(existingRow);
        const transitions = [
          ...existing.transitions,
          {
            from: existing.state,
            to: "outcome-unknown" as const,
            at: now,
            detail: "Interrupted after dispatch; awaiting reconciliation",
          },
        ];
        yield* wrapDb("markOutcomeUnknown.update", () =>
          db
            .prepare(
              `UPDATE idempotency_records
               SET state = 'outcome-unknown', reconciliation_token = ?, error_code = ?,
                   error_message = ?, attempt_count = ?, transitions_json = ?, updated_at = ?
               WHERE scope_key = ?`
            )
            .bind(
              params.reconciliationToken,
              ErrorCatalog.OutcomeUnknownError.code,
              params.errorMessage,
              Math.max(existing.attemptCount, params.attemptCount),
              JSON.stringify(transitions),
              now,
              params.scopeKey
            )
            .run()
        );
        return {
          ...existing,
          state: "outcome-unknown" as const,
          reconciliationToken: params.reconciliationToken,
          errorCode: ErrorCatalog.OutcomeUnknownError.code,
          errorMessage: params.errorMessage,
          attemptCount: Math.max(existing.attemptCount, params.attemptCount),
          transitions,
          updatedAt: now,
        };
      }),

      recordConflict: () => Effect.void,

      findByKey: Effect.fn("IdempotencyLedger.findByKey")(function* (idempotencyKey: string) {
        const row = yield* wrapDb("findByKey", () =>
          db
            .prepare("SELECT * FROM idempotency_records WHERE idempotency_key = ? ORDER BY updated_at DESC LIMIT 1")
            .bind(idempotencyKey)
            .first<Record<string, unknown>>()
        );
        return row ? Option.some(parseRow(row)) : Option.none<LedgerRecord>();
      }),

      listRecent: Effect.fn("IdempotencyLedger.listRecent")(function* (limit = 50) {
        const res = yield* wrapDb("listRecent", () =>
          db
            .prepare("SELECT * FROM idempotency_records ORDER BY updated_at DESC LIMIT ?")
            .bind(limit)
            .all<Record<string, unknown>>()
        );
        return (res.results ?? []).map(parseRow);
      }),

      getMetrics: Effect.fn("IdempotencyLedger.getMetrics")(function* () {
        const rows = yield* wrapDb("getMetrics", () =>
          db
            .prepare("SELECT state, replay_count FROM idempotency_records")
            .all<Record<string, unknown>>()
        );
        let succeededCount = 0;
        let failedCount = 0;
        let outcomeUnknownCount = 0;
        let claimedCount = 0;
        let totalReplays = 0;
        for (const r of rows.results ?? []) {
          totalReplays += Number(r.replay_count ?? 0);
          const s = String(r.state);
          if (s === "succeeded") succeededCount++;
          else if (s === "failed") failedCount++;
          else if (s === "outcome-unknown") outcomeUnknownCount++;
          else claimedCount++;
        }
        return {
          totalRecords: (rows.results ?? []).length,
          succeededCount,
          failedCount,
          outcomeUnknownCount,
          claimedCount,
          totalReplays,
          conflictsBlocked: 0,
        };
      }),

      reset: () => Effect.void,
    });
  }
}
