import { Schema } from "effect"

export const services = [
  { slug: "whole-body-cryotherapy", name: "Whole-body cryotherapy", minutes: 15, price: 65 },
  { slug: "infrared-sauna", name: "Infrared sauna", minutes: 45, price: 55 },
  { slug: "contrast-therapy", name: "Contrast therapy", minutes: 45, price: 85 },
  { slug: "compression-recovery", name: "Compression recovery", minutes: 30, price: 45 },
  { slug: "red-light-therapy", name: "Red light therapy", minutes: 20, price: 49 },
] as const

export const BookingSchema = Schema.Struct({
  serviceSlug: Schema.Literals(services.map((s) => s.slug)),
  customer: Schema.Struct({
    name: Schema.String.check(Schema.isPattern(/\S.*\S/), Schema.isMaxLength(120)),
    email: Schema.optional(
      Schema.String.check(Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/), Schema.isMaxLength(254)),
    ),
    phone: Schema.optional(
      Schema.String.check(Schema.isPattern(/^\+?[\d ().-]{7,22}$/), Schema.isPattern(/(?:\D*\d){7}/)),
    ),
  }).check(Schema.makeFilter((c) => !!(c.email || c.phone) || "Provide email or phone")),
  preferredTime: Schema.String.check(Schema.isMinLength(6), Schema.isMaxLength(120), Schema.isPattern(/\S/)),
  notes: Schema.optional(Schema.String.check(Schema.isMaxLength(1000))),
})
export type Booking = typeof BookingSchema.Type
export type Command = {
  action: "submit" | "reconcile" | "history"
  caller: string
  key: string
  body: unknown
}
export const ResultSchema = Schema.Struct({
  status: Schema.Number,
  body: Schema.Record(Schema.String, Schema.Unknown),
})
export type Result = { status: number; body: Record<string, unknown> }
export const AttemptSchema = Schema.Struct({
  number: Schema.Number,
  sentAt: Schema.Number,
  httpStatus: Schema.optional(Schema.Number),
  latencyMs: Schema.optional(Schema.Number),
  backoffMs: Schema.optional(Schema.Number),
})
export type Attempt = typeof AttemptSchema.Type

export const ActivitySchema = Schema.Struct({
  id: Schema.Number,
  traceId: Schema.String,
  attempt: Schema.optional(AttemptSchema),
  retryRevision: Schema.optional(Schema.String),
  service: Schema.String,
  stage: Schema.String,
  status: Schema.String,
  at: Schema.Number,
  duration: Schema.Number,
  key: Schema.String,
  message: Schema.String,
})
export type Activity = typeof ActivitySchema.Type
const ChaosFields = {
  offline: Schema.Boolean,
  latencyMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 30000 })),
  transient: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10 })),
  crashAfterAccept: Schema.Boolean,
}
export const ChaosSchema = Schema.Struct(ChaosFields)
export const PatchSchema = Schema.Struct({
  offline: Schema.optional(ChaosFields.offline),
  latencyMs: Schema.optional(ChaosFields.latencyMs),
  transient: Schema.optional(ChaosFields.transient),
  crashAfterAccept: Schema.optional(ChaosFields.crashAfterAccept),
})
export type Chaos = typeof ChaosSchema.Type
export const defaults: Chaos = { offline: false, latencyMs: 0, transient: 0, crashAfterAccept: false }
