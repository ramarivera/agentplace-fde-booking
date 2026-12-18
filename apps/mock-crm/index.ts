import { DurableObject } from "cloudflare:workers"
import { defaults, type Booking, type Chaos } from "../../packages/domain/index.ts"

// A separate commit boundary: the gateway cannot inspect or roll back CRM storage.
export class MockCRM extends DurableObject<unknown> {
  private sql = this.ctx.storage.sql
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env)
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS bookings(scope TEXT PRIMARY KEY, record TEXT NOT NULL); CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY, config TEXT, attempts INTEGER)",
    )
    this.sql.exec("INSERT OR IGNORE INTO settings VALUES(1,?,0)", JSON.stringify(defaults))
  }
  private settings() {
    const { config, attempts } = this.sql
      .exec<{ config: string; attempts: number }>("SELECT * FROM settings WHERE id=1")
      .one()
    return {
      chaos: JSON.parse(config) as Chaos,
      attempts,
      records: this.sql.exec("SELECT count(*) AS n FROM bookings").one().n,
    }
  }
  private update(config: Chaos) {
    this.sql.exec("UPDATE settings SET config=? WHERE id=1", JSON.stringify(config))
  }
  override async fetch(request: Request) {
    const path = new URL(request.url).pathname
    const { chaos } = this.settings()
    if (path === "/status") return Response.json(this.settings())
    if (path === "/configure") {
      this.update({ ...chaos, ...(await request.json<Partial<Chaos>>()) })
      return Response.json(this.settings())
    }
    const { scope, booking } = await request.json<{ scope: string; booking?: Booking }>()
    const lookup = () =>
      this.sql.exec<{ record: string }>("SELECT record FROM bookings WHERE scope=?", scope).toArray()[0]
    if (path === "/lookup") {
      const row = lookup()
      return row ? new Response(row.record) : new Response(null, { status: 404 })
    }
    if (path !== "/create" || !booking) return new Response(null, { status: 400 })
    this.sql.exec("UPDATE settings SET attempts=attempts+1 WHERE id=1")
    const current = this.settings().chaos
    if (current.offline || current.transient > 0) {
      if (!current.offline) this.update({ ...current, transient: current.transient - 1 })
      return new Response(null, { status: 503, headers: { "x-not-accepted": "true" } })
    }
    if (current.crashAfterAccept) this.update({ ...current, crashAfterAccept: false })
    if (current.latencyMs) await new Promise((resolve) => setTimeout(resolve, current.latencyMs))
    const record = JSON.stringify({ record: { crmRecordId: "CRM-" + crypto.randomUUID(), booking } })
    this.sql.exec("INSERT OR IGNORE INTO bookings VALUES(?,?)", scope, record)
    if (current.crashAfterAccept) {
      await this.ctx.storage.sync()
      throw new Error("Simulated loss of CRM response after commit")
    }
    return new Response(lookup()!.record, { status: 201, headers: { "Content-Type": "application/json" } })
  }
}

type Env = { TENANT_ID: string; CRM: DurableObjectNamespace }

// Private service binding only. The stack selects the tenant, never request metadata.
export default {
  fetch(request: Request, env: Env) {
    const path = new URL(request.url).pathname
    if (request.method !== "POST" || !["/create", "/lookup", "/status", "/configure"].includes(path)) {
      return new Response(null, { status: 404 })
    }
    return env.CRM.getByName(env.TENANT_ID).fetch(request)
  },
} satisfies ExportedHandler<Env>
