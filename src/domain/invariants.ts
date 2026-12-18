import {
  IntentFingerprint,
  IdempotencyKey,
  type BookingSubmissionInput,
} from "./contracts.ts";
import { type ValidationIssue } from "./errors.ts";

/**
 * Pure cross-field validation invariants (no Effect runtime required).
 * Ensures at least one reachable contact method (email or phone) and a
 * parseable or explicit non-empty preferred time window.
 */
export function validateBookingInvariants(
  input: BookingSubmissionInput
): readonly ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  const hasEmail = typeof input.customer.email === "string" && input.customer.email.trim().length > 0;
  const hasPhone = typeof input.customer.phone === "string" && input.customer.phone.trim().length > 0;

  if (!hasEmail && !hasPhone) {
    issues.push({
      field: "customer",
      message: "Provide at least one contact method: customer.email or customer.phone.",
    });
  }

  const trimmedTime = input.preferredTime.trim();
  if (trimmedTime.length < 6) {
    issues.push({
      field: "preferredTime",
      message: "preferredTime must be an ISO timestamp or clear date/time window.",
    });
  }

  return issues;
}

/**
 * Stable FNV-1a 64-bit hex digest (pure, synchronous, Workers + Node safe).
 */
function fnv1a64Hex(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * Canonical serialization of booking intent. Trims whitespace and normalizes
 * email casing so semantically identical retries yield identical fingerprints,
 * while any change to service, customer, time, or notes changes the hash.
 */
export function canonicalizeBookingIntent(input: BookingSubmissionInput): string {
  const canonical = {
    serviceSlug: input.serviceSlug,
    customer: {
      name: input.customer.name.trim().toLowerCase(),
      email: input.customer.email?.trim().toLowerCase() ?? "",
      phone: input.customer.phone?.replace(/[\s().-]/g, "") ?? "",
      address: input.customer.address?.trim().toLowerCase() ?? "",
    },
    preferredTime: input.preferredTime.trim().toLowerCase(),
    notes: input.notes?.trim() ?? "",
  };
  return JSON.stringify(canonical);
}

export function computeIntentFingerprint(
  tenantId: string,
  capability: string,
  input: BookingSubmissionInput
): IntentFingerprint {
  const payload = `${tenantId}|${capability}|${canonicalizeBookingIntent(input)}`;
  const h1 = fnv1a64Hex(payload);
  const h2 = fnv1a64Hex(`v1:${payload.length}:${payload}`);
  return IntentFingerprint.make(`fp_${h1}${h2}`);
}

/**
 * Deterministic fallback key used only when an upstream webhook (for example
 * Agentplace Luna without custom headers) omits Idempotency-Key.
 */
export function deriveFallbackIdempotencyKey(
  tenantId: string,
  fingerprint: IntentFingerprint
): IdempotencyKey {
  return IdempotencyKey.make(`auto_${tenantId}_${fingerprint.slice(3, 19)}`);
}

/**
 * Caller-scoped composite ledger key (Conductor Law rule 3: idempotency
 * identity includes tenant, caller, capability, and key).
 */
export function buildLedgerScopeKey(params: {
  readonly tenantId: string;
  readonly callerId: string;
  readonly capability: string;
  readonly idempotencyKey: string;
}): string {
  return `${params.tenantId}::${params.callerId}::${params.capability}::${params.idempotencyKey}`;
}
