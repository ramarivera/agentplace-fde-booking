import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { ChevronLeft, ChevronRight } from "lucide-react"
import { labels, type Action, type Control, type Entry, type Trace } from "./history"
import "./spotlight.css"

export type Actions = {
  attempts: Control["attempts"]
  inspect: (id: string) => void
  act: (action: Action, trace: Trace) => void
  busy: boolean
}

type Props = Actions & {
  name: string
  trace: Trace
  index: number
  count: number
  move: (index: number) => void
}

function AttemptRow({ entry, position }: { entry: Entry; position: number }) {
  const { attempt, message, status } = entry
  // Older activity measured the entire dispatch, including sleep. Only the
  // explicit 503 events introduced with Request path timed a single response.
  const legacyDecline = !attempt && message.startsWith("CRM 503.")
  const latency = attempt?.latencyMs ?? (legacyDecline ? entry.duration : undefined)
  const code = attempt?.httpStatus ?? (legacyDecline ? 503 : undefined)
  const at = new Date(attempt?.sentAt ?? entry.at).toISOString()
  const backoff = attempt?.backoffMs
  return (
    <li>
      <div className="attempt-id">
        <strong>Attempt #{attempt?.number ?? position}</strong>
        <time dateTime={at} title={at}>
          {at.slice(11, 23)} UTC
        </time>
      </div>
      <div className="attempt-detail">
        <div className="attempt-path">
          Gateway ledger <span>→</span> <code>CRM_SERVICE</code> <span>→</span> Mock CRM
        </div>
        <p>{message}</p>
      </div>
      <div>
        <small>Status</small>
        <span className="response-code" data-ok={code !== undefined && code < 300}>
          {code
            ? "HTTP " + code
            : status === "started"
              ? "In flight"
              : attempt
                ? "No response"
                : labels[status]}
        </span>
      </div>
      <div>
        <small>Latency</small>
        {status === "started" ? "Pending" : latency === undefined ? "No latency recorded" : latency + " ms"}
      </div>
      <div>
        <small>Backoff</small>
        {backoff !== undefined
          ? backoff + " ms"
          : status === "started"
            ? "Pending"
            : status === "retry"
              ? "Not recorded"
              : "None scheduled"}
      </div>
    </li>
  )
}

// The live snapshot is capped at 500 events. Fetch earlier rows only if
// the selected trace crosses that boundary, and keep appending SSE updates.
function useAttempts(trace: Trace, load: Control["attempts"]) {
  const recent = trace.entries.filter(
    (e) => e.stage === "crm" && (e.status !== "started" || (e === trace.latest && e.attempt)),
  )
  const first = recent[0]
  const clipped =
    first &&
    (first.attempt
      ? first.attempt.number > 1
      : !trace.entries.some((e) => e.stage === "crm" && e.status === "started"))
  const [earlier, setEarlier] = useState<readonly Entry[]>()
  const [error, setError] = useState(false)
  useEffect(() => {
    if (!clipped) return
    let cancelled = false
    load(trace.id).then(
      (result) => {
        if (!cancelled) setEarlier(result)
      },
      () => {
        if (!cancelled) setError(true)
      },
    )
    return () => {
      cancelled = true
    }
  }, [trace.id, clipped, load])
  const rows = earlier && first ? [...earlier.filter((e) => e.id < first.id), ...recent] : recent
  return { rows, missing: clipped && !earlier, error }
}

export function Spotlight({ trace, name, index, count, move, act, busy, inspect, attempts }: Props) {
  const { latest, status } = trace
  const { rows, missing, error } = useAttempts(trace, attempts)
  const list = useRef<HTMLOListElement>(null)
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight
  }, [rows.length])
  const total = rows.at(-1)?.attempt?.number ?? rows.length
  const retryable = status === "failed" && !!latest.retryRevision
  const note =
    !rows.length && status === "failed"
      ? "No write was dispatched."
      : status === "unknown"
        ? latest.message.startsWith("CRM confirmed")
          ? "CRM accepted the write. Reconcile the ledger."
          : "Acceptance unknown. Reconcile before retrying."
        : status === "failed"
          ? retryable
            ? "CRM declined the write. Retry uses the original booking."
            : "The original retry input isn't available."
          : status === "succeeded"
            ? "CRM confirmed the booking."
            : "The gateway is processing this booking."
  return (
    <section className="spotlight" aria-label="Retry spotlight">
      <div className="spot-head">
        <div className="booking-id">
          <h2>{name}</h2>
          <div>
            Booking <code title={latest.key}>{latest.key.slice(0, 12)}</code> · Trace{" "}
            <code title={trace.id}>{trace.id.slice(0, 10)}</code>
          </div>
        </div>
        <span className={"status " + status}>{labels[status]}</span>
        <strong>
          {missing
            ? error
              ? "History unavailable"
              : "Loading history"
            : total + " " + (total === 1 ? "attempt" : "attempts")}
        </strong>
        <nav aria-label="Bookings needing attention">
          <button
            disabled={count < 2}
            aria-label="Previous issue"
            onClick={() => move((index + count - 1) % count)}
          >
            <ChevronLeft size={16} />
          </button>
          {index + 1} / {count}
          <button disabled={count < 2} aria-label="Next issue" onClick={() => move((index + 1) % count)}>
            <ChevronRight size={16} />
          </button>
        </nav>
        <button className="primary" disabled={busy || !retryable} onClick={() => act("retry", trace)}>
          Retry now
        </button>
      </div>
      <ol ref={list} aria-label="CRM attempts">
        {missing && <li>{error ? "Could not load earlier attempts." : "Loading earlier attempts…"}</li>}
        {!missing && rows.map((entry, i) => <AttemptRow key={entry.id} entry={entry} position={i + 1} />)}
        {!rows.length && <li>No CRM attempt recorded. {latest.message}</li>}
      </ol>
      <div className="spot-actions">
        <span>{note}</span>
        <button className="button" onClick={() => inspect(trace.id)}>
          Inspect trace
        </button>
        <button
          className="button"
          disabled={busy || !latest.key || !rows.length || status !== "failed"}
          title="Read the saved result without resending the write"
          onClick={() => act("replay", trace)}
        >
          Replay
        </button>
        <button
          className="button"
          disabled={busy || !latest.key || status !== "unknown"}
          onClick={() => act("reconcile", trace)}
        >
          Reconcile
        </button>
      </div>
    </section>
  )
}
