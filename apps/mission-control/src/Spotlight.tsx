import { ChevronLeft, ChevronRight, RefreshCw } from "lucide-react"
import { dispatched, labels, latency, type Action, type Trace } from "./history"

export type Actions = {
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

function Fan() {
  return (
    <svg
      className="fan"
      aria-hidden="true"
      viewBox="0 0 720 280"
      preserveAspectRatio="none"
      fill="none"
      stroke="#f08027"
      strokeWidth=".85"
    >
      {Array.from({ length: 38 }, (_, i) => {
        const angle = (i * Math.PI) / 37
        const lift = 128 * Math.sin(angle)
        const x = 460 + 86 * Math.cos(angle)
        return (
          <path
            key={i}
            d={`M0 140 H240 C380 140 ${x - 75} ${140 - lift} ${x} ${140 - lift}
        C${x + 72} ${140 - lift} ${x + 72} ${140 + lift} ${x + 16} ${140 + lift}
        C${x - 60} ${140 + lift} 480 140 720 140`}
          />
        )
      })}
    </svg>
  )
}

export function Spotlight({ trace, name, index, count, move, act, busy, inspect }: Props) {
  const { latest, status } = trace
  const sent = dispatched(trace)
  const rejected = sent && (status === "retry" || status === "failed")
  const confirmed = latest.message.startsWith("CRM confirmed")
  const timing =
    rejected && latest.message.startsWith("CRM 503") ? latency(latest.duration).split(" ") : ["—"]
  const title =
    status === "retry" ? "Watch the retry" : status === "failed" ? "Inspect the failure" : "Verify the write"
  const evidence = rejected
    ? "The private Mock CRM Worker returned 503 and declined the write."
    : confirmed
      ? "The CRM accepted the write, but the ledger couldn't save the result."
      : sent
        ? "Acceptance unknown. Reconcile against the private CRM before sending another booking."
        : "The gateway couldn't verify this claim. No CRM dispatch was recorded."
  return (
    <section className="spotlight" aria-label="Retry spotlight">
      <div className="signal">
        <div className="spot-head">
          <RefreshCw size={17} />
          <strong>{name}</strong>
          <code>{trace.id.slice(0, 10)}</code>
          {count > 1 && (
            <div>
              <button aria-label="Previous issue" onClick={() => move((index + count - 1) % count)}>
                <ChevronLeft size={16} />
              </button>
              {index + 1} / {count}
              <button aria-label="Next issue" onClick={() => move((index + 1) % count)}>
                <ChevronRight size={16} />
              </button>
            </div>
          )}
        </div>
        <Fan />
        <div className="timing">
          <strong>
            {timing[0]} <span>{timing[1]}</span>
          </strong>
          CRM response time
        </div>
        <div className="axis">
          <span>Gateway ledger</span>
          <span>Service Binding</span>
          <strong>{rejected ? "CRM 503" : labels[status]}</strong>
        </div>
      </div>
      <div className="next">
        <b>Retry spotlight</b>
        <h2>{title}</h2>
        <p>{evidence}</p>
        <dl>
          <div>
            <dt>Gateway ledger</dt>
            <dd>{sent ? "Claimed" : "Unconfirmed"}</dd>
          </div>
          <div>
            <dt>Service Binding</dt>
            <dd>{rejected || confirmed ? "Reached CRM" : sent ? "Unconfirmed" : "Not dispatched"}</dd>
          </div>
          <div>
            <dt>Retry / Failure</dt>
            <dd>{labels[status]}</dd>
          </div>
        </dl>
        <div className="trace-actions">
          <button className="primary" onClick={() => inspect(trace.id)}>
            Inspect trace
          </button>
          <button
            className="button"
            disabled={busy || !latest.key || !sent || status !== "failed"}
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
      </div>
    </section>
  )
}
