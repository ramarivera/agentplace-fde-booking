import { Schema } from "effect";

export const ErrorCatalog = {
  ValidationError: {
    code: "BOOKING.VALIDATION_FAILED",
    category: "validation",
    httpStatus: 400,
    diagnosticMessage: "Booking request failed schema or contact validation",
    policy: { userFacing: true, recoverable: true, automaticRetry: false },
  },
  UnauthorizedWebhookError: {
    code: "GATEWAY.UNAUTHORIZED_WEBHOOK",
    category: "auth",
    httpStatus: 401,
    diagnosticMessage: "Webhook authentication failed",
    policy: { userFacing: false, recoverable: false, automaticRetry: false },
  },
  IdempotencyConflictError: {
    code: "CONDUCTOR.IDEMPOTENCY_CONFLICT",
    category: "conflict",
    httpStatus: 409,
    diagnosticMessage: "Idempotency key was already claimed with a different canonical intent",
    policy: { userFacing: true, recoverable: false, automaticRetry: false },
  },
  DownstreamUnavailableError: {
    code: "CRM.DOWNSTREAM_UNAVAILABLE",
    category: "dependency",
    httpStatus: 503,
    diagnosticMessage: "External CRM service is currently unavailable",
    policy: { userFacing: true, recoverable: true, automaticRetry: true },
  },
  OutcomeUnknownError: {
    code: "CONDUCTOR.OUTCOME_UNKNOWN",
    category: "ambiguous",
    httpStatus: 502,
    diagnosticMessage: "Downstream dispatch outcome is ambiguous; reconcile before retrying",
    policy: { userFacing: true, recoverable: true, automaticRetry: false },
  },
  LedgerPersistenceError: {
    code: "LEDGER.PERSISTENCE_FAILED",
    category: "storage",
    httpStatus: 500,
    diagnosticMessage: "Idempotency ledger failed to persist state before dispatch",
    policy: { userFacing: false, recoverable: true, automaticRetry: false },
  },
  ReconcileNotFoundError: {
    code: "CONDUCTOR.RECONCILE_NOT_FOUND",
    category: "not_found",
    httpStatus: 404,
    diagnosticMessage: "No ledger record found for the requested idempotency key",
    policy: { userFacing: true, recoverable: false, automaticRetry: false },
  },
} as const;

export interface DiagnosticCause {
  readonly name: string;
  readonly summary: string;
}

const privateCauses = new WeakMap<object, unknown>();

export function attachPrivateCause<T extends object>(error: T, cause: unknown): T {
  if (cause !== undefined) {
    privateCauses.set(error, cause);
  }
  return error;
}

export function getPrivateCause(error: object): unknown {
  return privateCauses.get(error);
}

export function scrubDiagnosticCause(cause: unknown): DiagnosticCause | undefined {
  if (cause === undefined || cause === null) return undefined;
  if (cause instanceof Error) {
    return {
      name: cause.name.slice(0, 64),
      summary: cause.message.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]").slice(0, 200),
    };
  }
  return {
    name: typeof cause,
    summary: String(cause).slice(0, 200),
  };
}

export const ValidationIssue = Schema.Struct({
  field: Schema.String,
  message: Schema.String,
});
export type ValidationIssue = typeof ValidationIssue.Type;

export class ValidationError extends Schema.TaggedError<ValidationError>()("ValidationError", {
  code: Schema.Literal(ErrorCatalog.ValidationError.code),
  httpStatus: Schema.Literal(ErrorCatalog.ValidationError.httpStatus),
  message: Schema.String,
  issues: Schema.Array(ValidationIssue),
}) {}

export class UnauthorizedWebhookError extends Schema.TaggedError<UnauthorizedWebhookError>()(
  "UnauthorizedWebhookError",
  {
    code: Schema.Literal(ErrorCatalog.UnauthorizedWebhookError.code),
    httpStatus: Schema.Literal(ErrorCatalog.UnauthorizedWebhookError.httpStatus),
    message: Schema.String,
  }
) {}

export class IdempotencyConflictError extends Schema.TaggedError<IdempotencyConflictError>()(
  "IdempotencyConflictError",
  {
    code: Schema.Literal(ErrorCatalog.IdempotencyConflictError.code),
    httpStatus: Schema.Literal(ErrorCatalog.IdempotencyConflictError.httpStatus),
    idempotencyKey: Schema.String,
    existingFingerprint: Schema.String,
    incomingFingerprint: Schema.String,
    message: Schema.String,
  }
) {}

export class DownstreamUnavailableError extends Schema.TaggedError<DownstreamUnavailableError>()(
  "DownstreamUnavailableError",
  {
    code: Schema.Literal(ErrorCatalog.DownstreamUnavailableError.code),
    httpStatus: Schema.Literal(ErrorCatalog.DownstreamUnavailableError.httpStatus),
    attempts: Schema.Number,
    upstreamStatus: Schema.optional(Schema.Number),
    retryable: Schema.Boolean,
    message: Schema.String,
  }
) {}

export class OutcomeUnknownError extends Schema.TaggedError<OutcomeUnknownError>()(
  "OutcomeUnknownError",
  {
    code: Schema.Literal(ErrorCatalog.OutcomeUnknownError.code),
    httpStatus: Schema.Literal(ErrorCatalog.OutcomeUnknownError.httpStatus),
    idempotencyKey: Schema.String,
    requestId: Schema.String,
    reconciliationToken: Schema.String,
    reconcileEndpoint: Schema.String,
    message: Schema.String,
  }
) {}

export class LedgerPersistenceError extends Schema.TaggedError<LedgerPersistenceError>()(
  "LedgerPersistenceError",
  {
    code: Schema.Literal(ErrorCatalog.LedgerPersistenceError.code),
    httpStatus: Schema.Literal(ErrorCatalog.LedgerPersistenceError.httpStatus),
    operation: Schema.String,
    message: Schema.String,
  }
) {}

export class ReconcileNotFoundError extends Schema.TaggedError<ReconcileNotFoundError>()(
  "ReconcileNotFoundError",
  {
    code: Schema.Literal(ErrorCatalog.ReconcileNotFoundError.code),
    httpStatus: Schema.Literal(ErrorCatalog.ReconcileNotFoundError.httpStatus),
    idempotencyKey: Schema.String,
    message: Schema.String,
  }
) {}

export type BookingConductorError =
  | ValidationError
  | UnauthorizedWebhookError
  | IdempotencyConflictError
  | DownstreamUnavailableError
  | OutcomeUnknownError
  | LedgerPersistenceError
  | ReconcileNotFoundError;
