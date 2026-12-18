import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { ActivitySchema, ChaosSchema, PatchSchema, ResultSchema } from "../domain/index.ts"
export const Snapshot = Schema.Struct({
  events: Schema.Array(ActivitySchema),
  chaos: ChaosSchema,
  attempts: Schema.Number,
  records: Schema.Number,
  cursor: Schema.Number,
})
export const Control = RpcGroup.make(
  Rpc.make("Submit", { payload: { key: Schema.String, body: Schema.Unknown }, success: ResultSchema }),
  Rpc.make("Reconcile", { payload: { key: Schema.String }, success: ResultSchema }),
  Rpc.make("History", {
    payload: {
      scope: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
      operation: Schema.Union([
        Schema.Literals(["reconcile", "replay", "conflict"]),
        Schema.Struct({ retry: Schema.String }),
      ]),
    },
    success: ResultSchema,
  }),
  Rpc.make("Attempts", { payload: { traceId: Schema.String }, success: Schema.Array(ActivitySchema) }),
  Rpc.make("Snapshot", { success: Snapshot }),
  Rpc.make("Configure", { payload: PatchSchema, success: ChaosSchema }),
)
