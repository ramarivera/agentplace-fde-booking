import { Elysia } from "elysia"
import { CloudflareAdapter } from "elysia/adapter/cloudflare-worker"
import { Effect, Layer } from "effect"
import { RpcServer, RpcSerialization } from "effect/rpc"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { Control, Snapshot } from "../../packages/rpc/index.ts"
import { services, type Activity, type Result, type Chaos } from "../../packages/domain/index.ts"
import type { Action, Env } from "./booking.ts"
export { Booking } from "./booking.ts"

function gateway(env: Env) {
  const dispatch = (caller: "operator" | "agent", action: Action, key = "", body: unknown = null) =>
    env.BOOKING.getByName(env.TENANT_ID).fetch("https://booking/execute", {
      method: "POST",
      body: JSON.stringify({ caller, action, key, body }),
    })
  const operator = <T>(action: Action, key = "", body?: unknown) =>
    Effect.promise(async () => {
      const response = await dispatch("operator", action, key, body)
      if (!response.ok) throw new Error("Action rejected")
      return response.json<T>()
    })
  const handlers = Control.toLayer({
    Submit: ({ key, body }) => operator<Result>("submit", key, body),
    Reconcile: ({ key }) => operator<Result>("reconcile", key),
    History: ({ scope, operation }) => operator<Result>("history", scope, operation),
    Attempts: ({ traceId }) => operator<Activity[]>("attempts", traceId),
    Snapshot: () => operator<typeof Snapshot.Type>("snapshot"),
    Configure: (patch) => operator<Chaos>("configure", "", patch),
  })
  const rpc = (request: Request) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const serve = yield* RpcServer.toHttpEffect(Control)
        const response = yield* serve.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request)),
        )
        return HttpServerResponse.toWeb(response)
      }).pipe(Effect.provide(Layer.merge(handlers, RpcSerialization.layerJson)), Effect.scoped),
    )
  const rest = async (action: "submit" | "reconcile", key: string, body?: unknown) => {
    const result = await (await dispatch("agent", action, key, body)).json<Result>()
    const headers = new Headers()
    if (result.body.replayed) headers.set("X-Idempotency-Replayed", "true")
    if (typeof result.body.traceId === "string") headers.set("X-Trace-Id", result.body.traceId)
    return Response.json(result.body, { status: result.status, headers })
  }
  const app = new Elysia({ adapter: CloudflareAdapter, aot: false })
    .onError(({ code }) =>
      Response.json(
        { error: code === "PARSE" ? "Invalid JSON" : "Request failed" },
        { status: code === "PARSE" ? 400 : code === "NOT_FOUND" ? 404 : 500 },
      ),
    )
    .get("/api/services", () => ({ services }))
    .get("/api/health", () => ({ ok: true }))
    .post("/api/bookings", ({ request, body }) =>
      rest(
        "submit",
        request.headers.get("idempotency-key") ?? request.headers.get("x-idempotency-key") ?? "",
        body,
      ),
    )
    .post("/api/reconcile/:key", ({ params }) => rest("reconcile", params.key))
    .get("/api/events/stream", ({ request }) => {
      const cursor = request.headers.get("last-event-id") ?? "0"
      return /^\d{1,15}$/.test(cursor)
        ? dispatch("operator", "stream", cursor)
        : new Response(null, { status: 400 })
    })
  return { app, rpc }
}
export default {
  async fetch(request: Request, env: Env) {
    const path = new URL(request.url).pathname.replace(/\/$/, "")
    if (path !== "/api/services" && path !== "/api/health") {
      const agent = path === "/api/bookings" || path.startsWith("/api/reconcile/")
      const secret = agent ? env.WEBHOOK_SECRET : env.OPERATOR_TOKEN
      const value = agent
        ? request.headers.get("x-webhook-secret")
        : request.headers.get("authorization")?.replace(/^Bearer /, "")
      if (!secret || value !== secret) return Response.json({ error: "Unauthorized" }, { status: 401 })
    }
    const { app, rpc } = gateway(env)
    if (path === "/rpc" && request.method === "POST") return rpc(request)
    return app.fetch(request)
  },
}
