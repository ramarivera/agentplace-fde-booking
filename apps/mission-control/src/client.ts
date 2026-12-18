import { useCallback, useEffect, useState, useMemo } from "react"
import { Schema } from "effect"
import {
  services,
  defaults,
  ActivitySchema,
  type Activity,
  type Chaos,
} from "../../../packages/domain/index.ts"
import { controlClient } from "../../../packages/rpc/client.ts"

const parseEvent = Schema.decodeUnknownSync(ActivitySchema)
type Scenario = "submit" | "invalid" | "replay" | "conflict" | "reconcile" | "retry"
export function useControl() {
  const [token, setToken] = useState(() => sessionStorage.getItem("formlab.token") ?? "")
  const [authorized, setAuthorized] = useState(false)
  const [connected, setConnected] = useState(false)
  const [error, setError] = useState("")
  const [events, setEvents] = useState<readonly Activity[]>([])
  const [chaos, setChaos] = useState<Chaos>(defaults)
  const rpc = useMemo(() => controlClient(location.origin + "/rpc", token), [token])

  useEffect(() => {
    if (!token) return
    const controller = new AbortController()
    const signal = controller.signal
    let retry: number | undefined
    let cursor: number | undefined
    async function connect() {
      try {
        if (cursor === undefined) {
          const snapshot = await rpc((client) => client.Snapshot())
          if (signal.aborted) return
          setAuthorized(true)
          setEvents(snapshot.events)
          setChaos(snapshot.chaos)
          cursor = snapshot.cursor
        }
        const res = await fetch("/api/events/stream", {
          signal,
          headers: { Authorization: "Bearer " + token, "Last-Event-ID": String(cursor) },
        })
        if (!res.ok || !res.body) throw new Error()
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
        setConnected(true)
        setError("")
        let buffer = ""
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) break
          buffer += chunk.value
          let end
          while ((end = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, end)
            buffer = buffer.slice(end + 2)
            if (block.startsWith("event: reset")) {
              cursor = undefined
              continue
            }
            const data = block.split("\n").find((line) => line.startsWith("data: "))
            if (!data) continue
            const event = parseEvent(JSON.parse(data.slice(6)))
            if (event.id <= (cursor ?? 0)) continue
            cursor = event.id
            setEvents((previous) => [event, ...previous].slice(0, 500))
            if (event.status === "unknown" || event.status === "retry")
              setChaos((prev) => ({
                ...prev,
                crashAfterAccept: event.status === "unknown" ? false : prev.crashAfterAccept,
                transient: event.status === "retry" ? Math.max(0, prev.transient - 1) : prev.transient,
              }))
          }
        }
      } catch {
        if (signal.aborted) return
        const check = await fetch("/api/events/stream", {
          headers: { Authorization: "Bearer " + token },
          signal,
        }).catch(() => undefined)
        void check?.body?.cancel()
        if (signal.aborted) return
        if (check?.status === 401) {
          lock()
          setError("Unauthorized")
          return
        }
        setError("Connection lost. Reconnecting…")
      }
      if (!signal.aborted) {
        setConnected(false)
        retry = window.setTimeout(connect, 1500)
      }
    }
    void connect()
    return () => {
      controller.abort()
      clearTimeout(retry)
    }
  }, [rpc, token])
  const attempts = useCallback((traceId: string) => rpc((c) => c.Attempts({ traceId })), [rpc])
  const unlock = (value: string) => {
    if (value === token) return
    sessionStorage.setItem("formlab.token", value)
    setToken(value)
    setError("")
  }
  const lock = () => {
    sessionStorage.removeItem("formlab.token")
    setToken("")
    setAuthorized(false)
    setEvents([])
    setChaos(defaults)
    setConnected(false)
    setError("")
  }
  const configure = async (patch: Partial<Chaos>) => {
    try {
      setChaos(await rpc((client) => client.Configure(patch)))
      setError("")
    } catch {
      setError("Couldn't update the CRM controls.")
    }
  }
  const run = async (action: Scenario, slug: string, key?: string, retryRevision?: string) => {
    try {
      if (action === "submit" || action === "invalid") {
        const body = {
          serviceSlug: slug,
          customer:
            action === "invalid" ? { name: "Sam Patel" } : { name: "Sam Patel", email: "sam@example.com" },
          preferredTime: "Next Tuesday at 10:00",
        }
        await rpc((c) => c.Submit({ key: crypto.randomUUID(), body }))
      } else {
        if (!key) throw new Error("Missing booking reference")
        if (action === "retry" && !retryRevision) throw new Error("Missing retry revision")
        const result = await rpc((c) =>
          c.History({ scope: key, operation: action === "retry" ? { retry: retryRevision! } : action }),
        )
        if (action === "retry" && result.status === 409) {
          setError("This failure is no longer eligible for retry.")
          return
        }
      }
      setChaos((await rpc((c) => c.Snapshot())).chaos)
      setError("")
    } catch {
      setError("Request interrupted. Check activity before resubmitting.")
    }
  }
  return {
    services,
    attempts,
    connected,
    error,
    events,
    chaos,
    run,
    configure,
    unlock,
    lock,
    authorized,
    locked: !token,
  }
}
