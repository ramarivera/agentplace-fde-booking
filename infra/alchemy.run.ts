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
    const crm = yield* Cloudflare.Worker("MockCrmService", {
      main: resolve("apps/mock-crm/index.ts"),
      compatibility: { date: "2026-10-01", flags: ["nodejs_compat"] },
      workersDev: false,
      env: {
        TENANT_ID: tenant,
        // Move existing SQLite namespaces intact. Fresh stages create an empty one.
        CRM: Cloudflare.DurableObject("CRM", { className: "MockCRM", transferredFrom: "Gateway" }),
      },
    })
    const worker = yield* Cloudflare.Worker("Gateway", {
      main: resolve("apps/gateway/index.ts"),
      // SSE keeps Booking active. Deferred updates can route the new Gateway
      // to the previous journal writer for up to five minutes.
      codeUpdateStrategy: { mode: "immediate" },
      assets: resolve("dist/web"),
      compatibility: { date: "2026-10-01", flags: ["nodejs_compat"] },
      env: {
        TENANT_ID: tenant,
        OPERATOR_TOKEN: yield* Config.Redacted("OPERATOR_TOKEN"),
        WEBHOOK_SECRET: yield* Config.Redacted("WEBHOOK_SECRET"),
        BOOKING: Cloudflare.DurableObject("BOOKING", { className: "Booking" }),
        CRM_SERVICE: crm,
      },
    })
    return { url: worker.url }
  }),
)
