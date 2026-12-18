import { Stack, localState } from "alchemy"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Effect, Config } from "effect"
import { resolve } from "node:path"
const tenant = process.env.TENANT_ID ?? "formlab"
if (!/^[a-z][a-z0-9-]{0,30}$/.test(tenant)) throw new Error("Invalid tenant")
export default Stack(
  "booking-" + tenant,
  { providers: Cloudflare.providers(), state: localState() },
  Effect.gen(function* () {
    const worker = yield* Cloudflare.Worker("Gateway", {
      main: resolve("apps/gateway/index.ts"),
      assets: resolve("dist/web"),
      compatibility: { date: "2026-10-01", flags: ["nodejs_compat"] },
      env: {
        TENANT_ID: tenant,
        OPERATOR_TOKEN: yield* Config.Redacted("OPERATOR_TOKEN"),
        WEBHOOK_SECRET: yield* Config.Redacted("WEBHOOK_SECRET"),
        BOOKING: Cloudflare.DurableObject("BOOKING", { className: "Booking" }),
        CRM: Cloudflare.DurableObject("CRM", { className: "MockCRM" }),
      },
    })
    return { url: worker.url }
  }),
)
