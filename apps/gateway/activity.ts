import type { Activity } from "../../packages/domain/index.ts"

export class Journal {
  private listeners = new Set<(entry: Activity) => void>()
  constructor(private sql: SqlStorage) {
    sql.exec("CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)")
  }
  append = (event: Omit<Activity, "id">) => {
    const { id } = this.sql
      .exec<{ id: number }>("INSERT INTO events(data) VALUES(?) RETURNING id", JSON.stringify(event))
      .one()
    for (const send of this.listeners) send({ ...event, id })
  }
  read(after = 0, latest = false) {
    return this.sql
      .exec<{ id: number; data: string }>(
        "SELECT id,data FROM events WHERE id>? ORDER BY id " + (latest ? "DESC LIMIT 500" : "ASC LIMIT 501"),
        after,
      )
      .toArray()
      .map(({ id, data }): Activity => ({ ...JSON.parse(data), id }))
  }
  attempts(traceId: string) {
    return this.sql
      .exec<{ id: number; data: string }>(
        `SELECT id,data FROM events WHERE json_extract(data,'$.traceId')=?
       AND json_extract(data,'$.stage')='crm' AND json_extract(data,'$.status')!='started'
       ORDER BY id`,
        traceId,
      )
      .toArray()
      .map(({ id, data }): Activity => ({ ...JSON.parse(data), id }))
  }
  stream(after: number) {
    let cleanup = () => {}
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const write = (text: string) => controller.enqueue(encoder.encode(text))
        const send = (entry: Activity) => {
          if ((controller.desiredSize ?? 0) < -512) {
            cleanup()
            controller.close()
            return
          }
          write("id: " + entry.id + "\nevent: activity\ndata: " + JSON.stringify(entry) + "\n\n")
        }
        const timer = setInterval(() => write(": ping\n\n"), 15000)
        cleanup = () => {
          clearInterval(timer)
          this.listeners.delete(send)
        }
        const missed = this.read(after)
        if (missed.length > 500) {
          write("event: reset\ndata: {}\n\n")
          cleanup()
          controller.close()
          return
        }
        write(": connected\n\n")
        missed.forEach(send)
        this.listeners.add(send)
      },
      cancel: () => cleanup(),
    })
    return new Response(stream, {
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform" },
    })
  }
}
