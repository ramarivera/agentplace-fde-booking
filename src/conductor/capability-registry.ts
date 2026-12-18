import { Schema } from "effect";
import { BookingSubmissionInput, IdempotencyKey } from "../domain/contracts.ts";

export interface CapabilityDescriptor<S extends Schema.Top> {
  readonly id: string;
  readonly kind: "read" | "write" | "sensitive";
  readonly binding: string;
  readonly autonomy: "never" | "auto-bounded";
  readonly idempotencyRequired: boolean;
  readonly inputSchema: S;
  readonly description: string;
}

export const CapabilityRegistry = {
  "booking.submit": {
    id: "booking.submit",
    kind: "write",
    binding: "BookingConductor.submit",
    autonomy: "auto-bounded",
    idempotencyRequired: true,
    inputSchema: BookingSubmissionInput,
    description:
      "Validate a customer service booking request, claim caller-scoped idempotency, and dispatch at most once to the downstream CRM.",
  } satisfies CapabilityDescriptor<typeof BookingSubmissionInput>,

  "booking.reconcile": {
    id: "booking.reconcile",
    kind: "read",
    binding: "BookingConductor.reconcile",
    autonomy: "auto-bounded",
    idempotencyRequired: false,
    inputSchema: Schema.Struct({ idempotencyKey: IdempotencyKey }),
    description:
      "Inspect external CRM evidence for an outcome-unknown dispatch and reconcile the ledger without re-dispatching.",
  },
} as const;

export type CapabilityId = keyof typeof CapabilityRegistry;
