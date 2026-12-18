import { DurableObject } from "cloudflare:workers"
import { Effect, Schema } from "effect"
import { makeConductor } from "../../packages/conductor/index.ts"
import { PatchSchema, type Command, type Chaos } from "../../packages/domain/index.ts"
import { capabilities as bookingActions } from "../../packages/conductor/booking.ts"
import { Journal } from "./activity.ts"

export type Env = {
  TENANT_ID: string
  BOOKING: DurableObjectNamespace
  CRM_SERVICE: Fetcher
  OPERATOR_TOKEN?: string
  WEBHOOK_SECRET?: string
}
const capabilities = {
  submit: { ...bookingActions.submit, roles: ["agent", "operator"] },
  reconcile: { ...bookingActions.reconcile, roles: ["agent", "operator"] },
  history: { kind: "sensitive", roles: ["operator"], gate: "existing-claim" },
  attempts: { kind: "read", roles: ["operator"], gate: "operator" },
  snapshot: { kind: "read", roles: ["operator"], gate: "operator" },
  configure: { kind: "sensitive", roles: ["operator"], gate: "explicit" },
  stream: { kind: "read", roles: ["operator"], gate: "operator" },
} as const
export type Action = keyof typeof capabilities
export class Booking extends DurableObject<Env> {
  private journal = new Journal(this.ctx.storage.sql)
  private crm = async (path: string, body: unknown) =>
    this.env.CRM_SERVICE.fetch("https://crm.internal" + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  private conductor = makeConductor(this.ctx.storage, this.crm, this.journal.append, this.env.TENANT_ID)
  private execute = Effect.fn("CapabilityExecutor.execute")(function* (
    self: Booking,
    cmd: Omit<Command, "action"> & { action: Action },
  ) {
    const { action, caller, body, key } = cmd
    if (!Object.hasOwn(capabilities, action) || !capabilities[action].roles.some((role) => role === caller))
      return new Response(null, { status: 403 })
    if (action === "attempts") return Response.json(self.journal.attempts(key))
    if (action === "stream") return self.journal.stream(Number(key))
    if (action === "snapshot" || action === "configure") {
      if (action === "configure" && !Schema.is(PatchSchema)(body)) return new Response(null, { status: 400 })
      const status = yield* Effect.promise(async () => {
        const response = await self.crm(action === "snapshot" ? "/status" : "/configure", body)
        return response.json<{ chaos: Chaos; attempts: number; records: number }>()
      })
      if (action === "configure") return Response.json(status.chaos)
      const events = self.journal.read(0, true)
      return Response.json({ ...status, events, cursor: events[0]?.id ?? 0 })
    }
    const result = yield* Effect.promise(() => self.conductor.execute({ caller, action, body, key }))
    return Response.json(result)
  })
  override async fetch(request: Request) {
    const cmd = await request.json<Omit<Command, "action"> & { action: Action }>()
    return Effect.runPromise(this.execute(this, cmd))
  }
}
