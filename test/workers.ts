import { convertV4MiniflareOptions } from "miniflare"
import { resolve } from "node:path"

type Bindings = { TENANT_ID: string; OPERATOR_TOKEN: string; WEBHOOK_SECRET: string }
type Bundles = { gateway: string; crm: string }

export function workers(bindings: Bindings, bundles?: Bundles) {
  const runtime = {
    modules: true as const,
    compatibilityDate: "2026-10-01",
    compatibilityFlags: ["nodejs_compat"],
  }
  return convertV4MiniflareOptions({
    unsafeInspectDurableObjects: !!bundles,
    workers: [
      {
        ...runtime,
        name: "gateway",
        ...(bundles
          ? { script: bundles.gateway }
          : {
              scriptPath: resolve("dist/worker/index.js"),
              assets: { routerConfig: { has_user_worker: true }, directory: resolve("dist/web") },
            }),
        bindings,
        serviceBindings: { CRM_SERVICE: "formlab-mock-crm" },
        durableObjects: { BOOKING: { className: "Booking", useSQLite: true } },
      },
      {
        ...runtime,
        name: "formlab-mock-crm",
        ...(bundles ? { script: bundles.crm } : { scriptPath: resolve("dist/crm/index.js") }),
        bindings: { TENANT_ID: bindings.TENANT_ID },
        durableObjects: { CRM: { className: "MockCRM", useSQLite: true } },
      },
    ],
  })
}
