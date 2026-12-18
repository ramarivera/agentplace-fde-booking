import { Effect, Option, Result, Schema, SchemaIssue } from "effect"
import { BookingSchema, services, type Booking } from "../domain/index.ts"

export const capabilities = {
  submit: {
    id: "booking.submit",
    kind: "write",
    binding: "/create",
    input: BookingSchema,
    autonomy: "auto-bounded",
    gate: "claim",
  },
  reconcile: {
    id: "booking.reconcile",
    kind: "write",
    binding: "/lookup",
    input: Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(160)),
    autonomy: "auto-bounded",
    gate: "existing-claim",
  },
} as const

const decodeBooking = Schema.decodeUnknownResult(capabilities.submit.input, { errors: "all" })
const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1()
const fields: Record<string, string> = {
  serviceSlug: "Select a service from the FormLab catalog.",
  customer: "Provide a name and at least one contact method.",
  "customer.name": "Provide the customer's name.",
  "customer.email": "Provide a valid email address.",
  "customer.phone": "Provide a valid phone number.",
  preferredTime: "Provide a preferred date and time or a time window.",
  notes: "Limit notes to 1000 characters.",
}

export function validateBooking(input: unknown) {
  const decoded = decodeBooking(input)
  if (Result.isSuccess(decoded)) return { booking: decoded.success }
  const paths = formatIssues(decoded.failure.issue).issues.map((i) => i.path?.join(".") || "booking")
  return {
    issues: [...new Set(paths)].map((field) => ({
      field,
      message: fields[field] ?? "Provide a valid booking.",
    })),
  }
}

export function serviceName(input: unknown) {
  const slug = typeof input === "object" && input && "serviceSlug" in input ? input.serviceSlug : null
  return services.find((service) => service.slug === slug)?.slug ?? "booking"
}

export function digest(value: string) {
  return Effect.promise(async () => {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
    return Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, "0")).join("")
  })
}

export function fingerprint(booking: Booking) {
  const { customer, serviceSlug, preferredTime, notes } = booking
  return digest(
    JSON.stringify([
      serviceSlug,
      customer.name.trim().toLowerCase(),
      customer.email?.trim().toLowerCase(),
      customer.phone?.replace(/[\s().-]/g, ""),
      preferredTime.trim().toLowerCase(),
      notes?.trim() ?? "",
    ]),
  )
}

const RecordSchema = Schema.Struct({
  crmRecordId: Schema.String.check(Schema.isPattern(/\S/)),
  booking: BookingSchema,
})
export type CrmRecord = typeof RecordSchema.Type
export type Crm = (path: string, body: unknown) => Promise<Response>
const decodeResponse = Schema.decodeUnknownOption(Schema.Struct({ record: RecordSchema }))

export type Outcome = { state: "succeeded"; record: CrmRecord } | { state: "failed" } | { state: "unknown" }

export const requestCrm = Effect.fn("Booking.requestCrm")(function* (
  crm: Crm,
  scope: string,
  expected: string,
  booking: Booking | undefined,
  declined: (duration: number, retry: boolean) => void,
): Effect.fn.Return<Outcome> {
  const path = booking ? capabilities.submit.binding : capabilities.reconcile.binding
  for (let attempt = 0; ; attempt++) {
    const sent = Date.now()
    const response = yield* Effect.tryPromise(() => crm(path, booking ? { scope, booking } : { scope })).pipe(
      Effect.option,
    )
    if (Option.isNone(response)) return { state: "unknown" }
    const res = response.value
    if (!res.ok) {
      // Only a definitive rejection can authorize another write. A lookup never writes.
      if (!booking || res.status !== 503 || res.headers.get("x-not-accepted") !== "true") {
        return { state: "unknown" }
      }
      declined(Date.now() - sent, attempt < 2)
      if (attempt === 2) return { state: "failed" }
      yield* Effect.sleep(50 * 2 ** attempt)
      continue
    }
    const decoded = yield* Effect.tryPromise(() => res.json()).pipe(
      Effect.option,
      Effect.map(Option.flatMap(decodeResponse)),
    )
    if (Option.isNone(decoded)) return { state: "unknown" }
    const { record } = decoded.value
    if ((yield* fingerprint(record.booking)) !== expected) return { state: "unknown" }
    return { state: "succeeded", record }
  }
})
