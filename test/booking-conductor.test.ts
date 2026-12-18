import { beforeAll, afterAll, it, expect } from "vitest"
import { build } from "esbuild"
import { Miniflare } from "miniflare"
import { workers } from "./workers.ts"
import { controlClient } from "../packages/rpc/client.ts"
import { services, defaults, type Chaos } from "../packages/domain/index.ts"

let mf: Miniflare
let base: string
let switchTenant: (tenant: string) => Promise<void>
const bindings = { TENANT_ID: "formlab", OPERATOR_TOKEN: "operator-test", WEBHOOK_SECRET: "agent-test" }
const booking = {
  serviceSlug: services[0].slug,
  customer: { name: "Elena Morales", email: "elena@example.com" },
  preferredTime: "Next Tuesday at 10:00",
}
const rpc = () => controlClient(base + "/rpc", bindings.OPERATOR_TOKEN)
const snapshot = () => rpc()((c) => c.Snapshot())
const configure = (patch: Partial<Chaos>) => rpc()((c) => c.Configure({ ...defaults, ...patch }))
const post = (key: string, body: unknown = booking, path = "/api/bookings") =>
  fetch(base + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-webhook-secret": bindings.WEBHOOK_SECRET,
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: JSON.stringify(body),
  })
const reconcile = (key: string) => post(key, {}, "/api/reconcile/" + key)
const store = () => mf.unsafeGetDurableObjectStorage("gateway", "Booking", { name: bindings.TENANT_ID })
const restart = async () => {
  await mf.unsafeEvictDurableObject("gateway", "Booking", { name: bindings.TENANT_ID })
  await mf.unsafeEvictDurableObject("formlab-mock-crm", "MockCRM", { name: bindings.TENANT_ID })
}
beforeAll(async () => {
  const bundle = await build({
    entryPoints: { gateway: "apps/gateway/index.ts", crm: "apps/mock-crm/index.ts" },
    outdir: "dist",
    bundle: true,
    format: "esm",
    platform: "browser",
    conditions: ["workerd", "worker"],
    external: ["cloudflare:*", "node:*"],
    write: false,
  })
  const gateway = bundle.outputFiles.find((file) => file.path.endsWith("/gateway.js"))!.text
  const crm = bundle.outputFiles.find((file) => file.path.endsWith("/crm.js"))!.text
  const options = (tenant: string) => workers({ ...bindings, TENANT_ID: tenant }, { gateway, crm })
  mf = new Miniflare(options(bindings.TENANT_ID))
  switchTenant = async (tenant) => {
    await mf.setOptions(options(tenant))
    base = (await mf.ready).origin
  }
  base = (await mf.ready).origin
})
afterAll(async () => {
  await mf?.dispose()
})
it("creates a durable booking once", async () => {
  const res = await post("create")
  expect(res.status).toBe(201)
  expect(
    (await res.json<{ crmRecord: { crmRecordId: string }; issues: unknown[] }>()).crmRecord.crmRecordId,
  ).toMatch(/^CRM-/)
  expect(await snapshot()).toMatchObject({ attempts: 1, records: 1 })
})
it("rejects incomplete and unknown services before dispatch", async () => {
  const before = await snapshot()
  for (const body of [
    { ...booking, customer: { name: "Elena" } },
    { ...booking, serviceSlug: "other" },
  ]) {
    const res = await post("invalid", body)
    expect(res.status).toBe(400)
    expect(
      (await res.json<{ crmRecord: { crmRecordId: string }; issues: unknown[] }>()).issues.length,
    ).toBeGreaterThan(0)
  }
  expect((await snapshot()).attempts).toBe(before.attempts)
})
it("replays explicit and normalized fallback keys", async () => {
  const before = await snapshot()
  for (const key of ["repeat", ""]) {
    const first = await post(key)
    const second = await post(key, {
      ...booking,
      customer: { ...booking.customer, email: "ELENA@example.com" },
    })
    expect(first.status).toBe(201)
    expect(second.status).toBe(200)
    expect(second.headers.get("x-idempotency-replayed")).toBe("true")
    expect(
      (await second.json<{ crmRecord: { crmRecordId: string }; issues: unknown[] }>()).crmRecord,
    ).toEqual((await first.json<{ crmRecord: { crmRecordId: string }; issues: unknown[] }>()).crmRecord)
  }
  expect((await snapshot()).attempts).toBe(before.attempts + 2)
})
it("only retries explicit pre-acceptance refusals", async () => {
  const before = await snapshot()
  await configure({ offline: true })
  try {
    expect((await post("offline")).status).toBe(503)
    expect(await snapshot()).toMatchObject({ attempts: before.attempts + 3, records: before.records })
    expect(
      await (await store()).exec("SELECT state,record FROM booking_ledger WHERE state='failed'"),
    ).toEqual([{ state: "failed", record: null }])
  } finally {
    await configure({})
  }
})
it("joins simultaneous dispatches with one CRM write", async () => {
  const before = await snapshot()
  await configure({ latencyMs: 150 })
  try {
    const results = await Promise.all(Array.from({ length: 3 }, () => post("race")))
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 201])
    expect(
      new Set(
        await Promise.all(
          results.map(
            async (r) =>
              (await r.json<{ crmRecord: { crmRecordId: string }; issues: unknown[] }>()).crmRecord
                .crmRecordId,
          ),
        ),
      ).size,
    ).toBe(1)
    expect((await snapshot()).attempts).toBe(before.attempts + 1)
  } finally {
    await configure({})
  }
})
it("conflicts on changed intent", async () => {
  const before = await snapshot()
  await post("changed")
  expect((await post("changed", { ...booking, notes: "other" })).status).toBe(409)
  expect((await snapshot()).attempts).toBe(before.attempts + 1)
})
it("loses the actual DO transport response after commit and reconciles without resending", async () => {
  const before = await snapshot()
  await configure({ crashAfterAccept: true })
  expect((await post("lost")).status).toBe(502)
  expect((await post("lost")).status).toBe(502)
  expect((await reconcile("lost")).status).toBe(200)
  expect(await snapshot()).toMatchObject({ attempts: before.attempts + 1, records: before.records + 1 })
})
it("retains history and confirmed CRM evidence across both object restarts", async () => {
  const first = await post("restart")
  const before = await snapshot()
  await restart()
  const again = await post("restart")
  expect(again.status).toBe(200)
  expect((await again.json<{ crmRecord: unknown }>()).crmRecord).toEqual(
    (await first.json<{ crmRecord: unknown }>()).crmRecord,
  )
  const now = await snapshot()
  expect(now.attempts).toBe(before.attempts)
  expect(now.events).toContainEqual(before.events[0])
})
it("fails closed when the durable claim cannot be persisted", async () => {
  const before = await snapshot()
  const db = await store()
  await db.exec("ALTER TABLE booking_ledger RENAME TO unavailable")
  try {
    expect((await post("no-write")).status).toBe(503)
    expect((await snapshot()).attempts).toBe(before.attempts)
  } finally {
    await db.exec("ALTER TABLE unavailable RENAME TO booking_ledger")
  }
})
it("keeps an interrupted claim closed after restart and looks up evidence", async () => {
  const before = await snapshot()
  await post("interrupted")
  const db = await store()
  await db.exec(
    "UPDATE booking_ledger SET state='claimed',record=NULL WHERE rowid=(SELECT max(rowid) FROM booking_ledger)",
  )
  await restart()
  expect((await post("interrupted")).status).toBe(502)
  expect((await reconcile("interrupted")).status).toBe(200)
  expect((await snapshot()).attempts).toBe(before.attempts + 1)
})
it("separates agent and operator identity and rejects anonymous access", async () => {
  expect((await fetch(base + "/api/events/stream")).status).toBe(401)
  expect((await fetch(base + "/api/bookings", { method: "POST" })).status).toBe(401)
  expect((await post("both")).status).toBe(201)
  const op = await rpc()((c) => c.Submit({ key: "both", body: booking }))
  expect(op.status).toBe(201)
  expect((await rpc()((c) => c.Submit({ key: "both", body: booking }))).status).toBe(200)
})
it("reconnects SSE at the first missed event and receives live updates", async () => {
  const stream = async (cursor: number) => {
    const response = await fetch(base + "/api/events/stream", {
      headers: { authorization: "Bearer " + bindings.OPERATOR_TOKEN, "last-event-id": String(cursor) },
      signal: AbortSignal.timeout(4000),
    })
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    return async () => {
      let text = ""
      while (!text.includes("data: ")) {
        const chunk = await reader.read()
        if (chunk.done) throw new Error("stream ended")
        text += chunk.value
      }
      await reader.cancel()
      return Number(text.match(/id: (\d+)/)?.[1])
    }
  }
  const { cursor } = await snapshot()
  const live = await stream(cursor)
  await post("sse")
  expect(await live()).toBe(cursor + 1)
  const resumed = await stream(cursor + 1)
  expect(await resumed()).toBe(cursor + 2)
})
it("isolates booking, CRM, traces and chaos settings across tenants", async () => {
  await post("tenant-shared")
  const original = await snapshot()
  await switchTenant("other-studio")
  try {
    expect(await snapshot()).toMatchObject({ attempts: 0, records: 0, events: [] })
    expect((await post("tenant-shared")).status).toBe(201)
    await configure({ offline: true })
  } finally {
    await switchTenant(bindings.TENANT_ID)
  }
  expect(await snapshot()).toEqual(original)
  expect((await post("tenant-shared")).status).toBe(200)
})
it("uses the chosen historical scope after a reload without creating a new booking", async () => {
  const before = await snapshot()
  await configure({ crashAfterAccept: true })
  await post("historical")
  await restart()
  const scope = (await snapshot()).events[0]!.key
  for (const operation of ["reconcile", "replay", "conflict"] as const) {
    const result = await rpc()((c) => c.History({ scope, operation }))
    expect(result.status).toBe(operation === "conflict" ? 409 : 200)
  }
  expect((await snapshot()).attempts).toBe(before.attempts + 1)
})
it("recovers if persistence fails after the independent CRM commits", async () => {
  const before = await snapshot()
  const db = await store()
  await db.exec(
    "CREATE TRIGGER reject_success BEFORE UPDATE OF state ON booking_ledger WHEN NEW.state='succeeded' BEGIN SELECT RAISE(FAIL,'injected storage failure'); END",
  )
  try {
    expect((await post("post-commit")).status).toBe(502)
  } finally {
    await db.exec("DROP TRIGGER reject_success")
  }
  await restart()
  expect((await post("post-commit")).status).toBe(502)
  expect((await reconcile("post-commit")).status).toBe(200)
  expect(await snapshot()).toMatchObject({ attempts: before.attempts + 1, records: before.records + 1 })
})
it("supports URL-encoded keys and rejects oversized keys", async () => {
  const key = "client 1+2"
  await configure({ crashAfterAccept: true })
  const lost = await post(key)
  expect(lost.status).toBe(502)
  const { reconcileEndpoint } = await lost.json<{ reconcileEndpoint: string }>()
  expect((await post("", {}, reconcileEndpoint)).status).toBe(200)
  expect((await post("a".repeat(161))).status).toBe(400)
})

it("writes through the service binding into the private CRM Worker's SQLite object", async () => {
  const gateway = await mf.getBindings("gateway")
  expect(gateway).toHaveProperty("CRM_SERVICE")
  expect(gateway).not.toHaveProperty("CRM")
  const crm = await mf.getBindings("formlab-mock-crm")
  expect(crm).toHaveProperty("CRM")
  expect(crm).not.toHaveProperty("BOOKING")
  expect(crm).not.toHaveProperty("WEBHOOK_SECRET")
  expect(crm).not.toHaveProperty("OPERATOR_TOKEN")
  const db = await mf.unsafeGetDurableObjectStorage("formlab-mock-crm", "MockCRM", {
    name: bindings.TENANT_ID,
  })
  const result = await post("binding-test")
  expect(result.status).toBe(201)
  const { crmRecord } = await result.json<{ crmRecord: { crmRecordId: string } }>()
  const rows = await db.exec(
    "SELECT record FROM bookings WHERE json_extract(record, '$.record.crmRecordId') = ?",
    crmRecord.crmRecordId,
  )
  expect(rows).toHaveLength(1)
  expect(JSON.parse(String(rows[0]!.record))).toEqual({ record: crmRecord })
  const leaked = await fetch(base + "/status", {
    method: "POST",
    headers: { authorization: "Bearer " + bindings.OPERATOR_TOKEN },
  })
  expect(leaked.status).toBe(404)
})

it("resumes a declined booking once per failure revision across restarts", async () => {
  const before = await snapshot()
  await configure({ offline: true })
  try {
    expect((await post("operator-retry")).status).toBe(503)
    const failure = (await snapshot()).events[0]!
    const retry = (revision: string) =>
      rpc()((c) => c.History({ scope: failure.key, operation: { retry: revision } }))
    expect(failure.retryRevision).toBeTruthy()
    await restart()
    const attempts = async () =>
      (await snapshot()).events
        .filter((e) => e.traceId === failure.traceId && e.attempt && e.status !== "started")
        .reverse()
    const rows = await attempts()
    expect(await rpc()((c) => c.Attempts({ traceId: failure.traceId }))).toEqual(rows)
    expect(rows.map((e) => e.attempt?.backoffMs)).toEqual([50, 100, undefined])
    rows.forEach((e, i) => {
      expect(e.attempt).toMatchObject({ number: i + 1, httpStatus: 503, latencyMs: e.duration })
      expect(e.attempt!.sentAt).toBeLessThanOrEqual(e.at)
      expect(JSON.stringify(e)).not.toContain(booking.customer.email)
    })
    const requests = await Promise.all([retry(failure.retryRevision!), retry(failure.retryRevision!)])
    expect(requests.map((r) => r.status).sort()).toEqual([409, 503])
    expect((await retry(failure.retryRevision!)).status).toBe(409)
    await configure({})
    const next = (await snapshot()).events[0]!
    expect((await retry(next.retryRevision!)).status).toBe(201)
    expect((await retry(next.retryRevision!)).status).toBe(409)
    expect((await attempts()).map((e) => e.attempt!.number)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect((await attempts()).at(-1)?.attempt?.httpStatus).toBe(201)
    expect((await post("operator-retry")).status).toBe(200)
    expect(await snapshot()).toMatchObject({ attempts: before.attempts + 7, records: before.records + 1 })
  } finally {
    await configure({})
  }
})

it("keeps response latency absent after transport loss and refuses retry", async () => {
  await configure({ crashAfterAccept: true })
  expect((await post("no-retry")).status).toBe(502)
  const { events, attempts } = await snapshot()
  const lost = events[0]!
  expect(lost.attempt?.number).toBe(1)
  expect(lost.attempt?.httpStatus).toBeUndefined()
  expect(lost.attempt?.latencyMs).toBeUndefined()
  expect(lost.retryRevision).toBeUndefined()
  expect((await rpc()((c) => c.History({ scope: lost.key, operation: { retry: "stale" } }))).status).toBe(409)
  expect((await snapshot()).attempts).toBe(attempts)
})
