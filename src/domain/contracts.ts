import { Schema } from "effect";
import { SERVICE_SLUGS } from "./catalog.ts";

// Branded Entity IDs (Effect v4 Schema.brand)
export const RequestId = Schema.String.check(Schema.isMinLength(4)).pipe(
  Schema.brand("@AgentplaceFDE/RequestId")
);
export type RequestId = typeof RequestId.Type;

export const IdempotencyKey = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(160)
).pipe(Schema.brand("@AgentplaceFDE/IdempotencyKey"));
export type IdempotencyKey = typeof IdempotencyKey.Type;

export const CrmRecordId = Schema.String.check(Schema.isMinLength(4)).pipe(
  Schema.brand("@AgentplaceFDE/CrmRecordId")
);
export type CrmRecordId = typeof CrmRecordId.Type;

export const TenantId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{1,48}$/)
).pipe(Schema.brand("@AgentplaceFDE/TenantId"));
export type TenantId = typeof TenantId.Type;

export const IntentFingerprint = Schema.String.check(Schema.isMinLength(8)).pipe(
  Schema.brand("@AgentplaceFDE/IntentFingerprint")
);
export type IntentFingerprint = typeof IntentFingerprint.Type;

export const ServiceSlugSchema = Schema.Literals(SERVICE_SLUGS);

export const CustomerContactSchema = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(120)).annotate({
    title: "Customer full name",
  }),
  email: Schema.optional(
    Schema.String.check(Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/))
  ),
  phone: Schema.optional(
    Schema.String.check(Schema.isPattern(/^[+\d][\d\s().-]{6,22}$/))
  ),
  address: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
});
export type CustomerContact = typeof CustomerContactSchema.Type;

export const BookingSubmissionInput = Schema.Struct({
  serviceSlug: ServiceSlugSchema,
  customer: CustomerContactSchema,
  preferredTime: Schema.String.check(Schema.isMinLength(6), Schema.isMaxLength(80)).annotate({
    title: "Preferred service time",
    description: "ISO-8601 timestamp or explicit date/window string",
  }),
  notes: Schema.optional(Schema.String.check(Schema.isMaxLength(600))),
  source: Schema.optional(Schema.String.check(Schema.isMaxLength(80))),
});
export type BookingSubmissionInput = typeof BookingSubmissionInput.Type;

export const LedgerStateSchema = Schema.Literals([
  "claimed",
  "succeeded",
  "failed",
  "outcome-unknown",
]);
export type LedgerState = typeof LedgerStateSchema.Type;

export const KeySourceSchema = Schema.Literals(["header", "deterministic-fallback"]);
export type KeySource = typeof KeySourceSchema.Type;

export interface StateTransition {
  readonly from: LedgerState | "admitted";
  readonly to: LedgerState;
  readonly at: string;
  readonly detail: string;
}

export interface CrmBookingRecord {
  readonly crmRecordId: CrmRecordId;
  readonly idempotencyKey: IdempotencyKey;
  readonly tenantId: TenantId;
  readonly serviceSlug: typeof ServiceSlugSchema.Type;
  readonly serviceName: string;
  readonly customer: CustomerContact;
  readonly preferredTime: string;
  readonly notes?: string;
  readonly createdAt: string;
}

export interface SpanRecord {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly startMs: number;
  readonly durationMs: number;
  readonly status: "ok" | "error";
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}

export interface LedgerRecord {
  readonly scopeKey: string;
  readonly tenantId: TenantId;
  readonly callerId: string;
  readonly idempotencyKey: IdempotencyKey;
  readonly keySource: KeySource;
  readonly capability: "booking.submit";
  readonly intentFingerprint: IntentFingerprint;
  readonly state: LedgerState;
  readonly requestId: RequestId;
  readonly request: BookingSubmissionInput;
  readonly crmRecord?: CrmBookingRecord;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly reconciliationToken?: string;
  readonly attemptCount: number;
  readonly replayCount: number;
  readonly traceId?: string;
  readonly transitions: readonly StateTransition[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BookingSuccessPayload {
  readonly status: "created" | "replayed";
  readonly replayed: boolean;
  readonly requestId: RequestId;
  readonly idempotencyKey: IdempotencyKey;
  readonly keySource: KeySource;
  readonly intentFingerprint: IntentFingerprint;
  readonly ledgerState: LedgerState;
  readonly traceId?: string;
  readonly crmRecord: CrmBookingRecord;
}

export interface ReconciliationResult {
  readonly status: "reconciled" | "already-succeeded" | "not-found-in-crm";
  readonly idempotencyKey: IdempotencyKey;
  readonly ledgerState: LedgerState;
  readonly crmRecord?: CrmBookingRecord;
  readonly message: string;
}

export const ChaosConfigSchema = Schema.Struct({
  offline: Schema.Boolean,
  failNextCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  latencyMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(10_000)),
  crashAfterAccept: Schema.Boolean,
});
export type ChaosConfig = typeof ChaosConfigSchema.Type;
