import { useState, type ReactNode, type CSSProperties } from "react"
import {
  Archive,
  ArrowDownWideNarrow,
  ChevronDown,
  CircleDashed,
  Database,
  ListChecks,
  RefreshCcw,
  ScanSearch,
  Send,
  Timer,
  Workflow,
} from "lucide-react"
import { Beams } from "./Beams"
import { destination, percentile, running, stages, visits, type Control, type Trace } from "./history"

const icons = [ListChecks, Database, Archive, Send, RefreshCcw, CircleDashed, ScanSearch]

const spokeCount = 16

function Rosette({ count, total, active }: { count: number; total: number; active: boolean }) {
  const filled = count ? Math.max(1, Math.round((count / total) * spokeCount)) : 0
  return (
    <svg
      className="rosette"
      width="26"
      height="26"
      viewBox="0 0 26 26"
      aria-hidden="true"
      data-traffic={count > 0}
      data-active={active}
    >
      <g>
        {Array.from({ length: spokeCount }, (_, i) => (
          <rect
            key={i}
            x="12"
            y="0.75"
            width="2"
            height="7.25"
            rx="1"
            fill={i < filled ? "currentColor" : "#B8BFCD"}
            opacity={i < filled ? 1 : 0.45}
            transform={`rotate(${(i * 360) / spokeCount} 13 13)`}
          />
        ))}
      </g>
    </svg>
  )
}

type Props = {
  children: ReactNode
  allTraces: Trace[]
  services: Control["services"]
  traces: Trace[]
  connected: boolean
  filter: string
  setFilter: (filter: string) => void
}

export function Flow({ children, allTraces, services, traces, connected, filter, setFilter }: Props) {
  const [sort, setSort] = useState("Catalog order")
  const [hover, setHover] = useState("")
  const queues = services.map((service) => {
    const requests = traces.filter((t) => t.latest.service === service.slug)
    const active = requests.filter(running).length
    const unknown = requests.filter((t) => t.status === "unknown").length
    return { service, count: requests.length, active, unknown }
  })
  // Filtering should not move the clicked queue away from the pointer.
  if (sort !== "Catalog order") {
    const totals = new Map<string, number>()
    for (const trace of allTraces) {
      if (sort === "Most active" && !running(trace)) continue
      const slug = trace.latest.service
      totals.set(slug, (totals.get(slug) ?? 0) + 1)
    }
    queues.sort((a, b) => (totals.get(b.service.slug) ?? 0) - (totals.get(a.service.slug) ?? 0))
  }
  const max = Math.max(1, ...queues.map((q) => q.count))
  const highlight = (id: string) => ({
    onMouseEnter: () => setHover(id),
    onMouseLeave: () => setHover(""),
    onFocus: () => setHover(id),
    onBlur: () => setHover(""),
    onClick: () => setFilter(filter === id ? "" : id),
    "aria-pressed": filter === id,
  })
  const finished = traces.filter((t) => !running(t))
  const created = finished.filter((t) => t.latest.stage === "crm" && t.status === "succeeded").length
  const replayed = finished.filter((t) => t.status === "replayed").length
  return (
    <section aria-label="Booking flow" className="flow">
      <div className="map-bar">
        <div className="section-title">
          <Workflow size={16} />
          <h2>Booking flow</h2>
        </div>
        {children}
        <div className="legend">
          <span>
            <i className="moving" />
            In flight
          </span>
          <span>
            <i className="waiting" />
            Waiting
          </span>
          <span>
            <i />
            Recent
          </span>
        </div>
        <label className="select">
          <ArrowDownWideNarrow size={14} />
          {sort}
          <ChevronDown size={13} />
          <select aria-label="Sort service queues" value={sort} onChange={(e) => setSort(e.target.value)}>
            {["Catalog order", "Most requests", "Most active"].map((option) => (
              <option key={option}>{option}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="map-head">
        <span>Service queues</span>
        <span>Destinations</span>
        <span>Requests</span>
      </div>
      <div className="map">
        <div className="queues">
          {queues.map(({ service, count, active, unknown }) => (
            <button key={service.slug} className="queue" {...highlight(service.slug)}>
              <Rosette count={count} total={max} active={active > 0} />
              <span className="queue-name">{service.name}</span>
              <strong>{count}</strong>
              <span className="queue-meta">
                <span>{active} in flight</span>
                <span>{unknown} unresolved</span>
              </span>
              <span className="bar">
                <span style={{ width: (count / max) * 100 + "%" }} />
              </span>
            </button>
          ))}
        </div>
        <Beams
          services={queues.map((q) => q.service)}
          traces={traces}
          focus={hover || filter}
          live={connected}
        />
        <div className="stages">
          {stages.map((stage, i) => {
            const Icon = icons[i]!
            const requests = traces.filter((t) => visits(t, stage))
            const current = requests.filter(
              (t) => destination(t.latest) === stage.id && (running(t) || t.status === "unknown"),
            ).length
            const times = requests.flatMap((t) =>
              t.entries
                .filter(
                  (e) => (e.stage === stage.id || destination(e) === stage.id) && e.status !== "started",
                )
                .map((e) => e.duration),
            )
            return (
              <button
                key={stage.id}
                className="stage"
                style={{ "--hue": stage.color } as CSSProperties}
                {...highlight(stage.id)}
              >
                <span className="stage-icon">
                  <Icon size={17} strokeWidth={2} />
                </span>
                <span className="stage-name">
                  {stage.name}
                  <small>{stage.detail}</small>
                </span>
                <span className="stage-count">
                  {requests.length}
                  <small>
                    {current
                      ? current + (["unknown", "retry"].includes(stage.id) ? " waiting" : " active")
                      : times.length
                        ? percentile(times) + " p95"
                        : "Idle"}
                  </small>
                </span>
              </button>
            )
          })}
        </div>
      </div>
      <div className="summary">
        <span>
          <strong>{services.length}</strong> services
        </span>
        <span>
          <strong>{created}</strong> CRM successes
        </span>
        <span>
          <strong>{replayed}</strong> {replayed === 1 ? "replay" : "replays"}
        </span>
        <span>
          <Timer size={14} />
          p95 duration <strong>{percentile(finished.map((t) => t.duration))}</strong>
        </span>
      </div>
    </section>
  )
}
