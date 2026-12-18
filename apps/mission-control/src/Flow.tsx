import { useState, type CSSProperties } from "react"
import { Archive, ArrowRight, Check, Cloud, Database, RefreshCw, Server, Zap, X } from "lucide-react"
import { Beams, compact, nodes, type Hop } from "./Beams"
import { bookingRequest, dispatched, running, matches, percentile, type Control, type Trace } from "./history"
import { Spotlight, type Actions } from "./Spotlight"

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

type Props = Actions & {
  allTraces: Trace[]
  services: Control["services"]
  traces: Trace[]
  connected: boolean
  filter: string
  setFilter: (filter: string) => void
  hop: string
  setHop: (hop: string) => void
}

const icons = {
  source: Zap,
  ledger: Database,
  cache: Archive,
  crm: Server,
  synced: Check,
  attention: RefreshCw,
}
const hops = Object.keys(nodes) as Hop[]
const names = {
  source: "Agentplace Luna",
  ledger: "Gateway ledger",
  cache: "Replay cache",
  crm: "Mock CRM",
  synced: "Synced to CRM",
  attention: "Retry / Failure",
}
const branches = [
  ["source", "ledger"],
  ["ledger", "cache"],
  ["ledger", "crm"],
  ["crm", "synced"],
  ["crm", "attention"],
] as const

export function Flow({
  services,
  traces,
  allTraces,
  connected,
  filter,
  setFilter,
  hop,
  setHop,
  ...actions
}: Props) {
  const [hover, setHover] = useState("")
  const [spot, setSpot] = useState("")
  const bookings = traces.filter(bookingRequest)
  const group = (id: string) => bookings.filter((t) => matches(t, id))
  const issueCount = group("attention").length
  // Keep the selected manual retry visible through its final response.
  const attention = bookings.filter(
    (t) => matches(t, "attention") || (t.id === spot && t.entries.some((e) => e.retryRevision)),
  )
  const target = attention.find((t) => t.id === spot)
  const current = target ?? attention[0]
  const serviceName = (t: Trace) => services.find((s) => s.slug === t.latest.service)?.name ?? "Booking"
  const synced = group("synced")
  const cached = group("cache")
  const crm = group("crm")
  const details = {
    source: bookings.length + " received",
    ledger: group("ledger").length + " checked",
    cache: cached.length + " blocked · 0 writes",
    crm: crm.length + " dispatched",
    synced:
      synced.length +
      " synced" +
      (synced.length ? " · " + percentile(synced.map((t) => t.duration)) + " p95" : ""),
    attention: issueCount === 1 ? "1 needs attention" : issueCount + " need attention",
  }
  const metrics = [
    ["source", bookings.length === 1 ? "request" : "requests"],
    ["synced", "synced"],
    ["cache", cached.length === 1 ? "duplicate blocked" : "duplicates blocked"],
    ["attention", issueCount === 1 ? "needs attention" : "need attention"],
    ["pending", "in flight"],
    ["blocked", "rejected"],
  ] as const
  const routes = branches.map(([from, to]) => {
    const requests = group(to).filter((t) => from !== "crm" || dispatched(t))
    return { from, to, count: requests.length, active: connected && requests.some(running) }
  })
  const toggle = (id: string) => {
    setSpot("")
    setHop(hop === id ? "" : id)
  }
  const queues = services.map((service) => ({
    service,
    requests: allTraces.filter((t) => bookingRequest(t) && t.latest.service === service.slug),
  }))
  const max = Math.max(1, ...queues.map((q) => q.requests.length))
  const showRetry = () => {
    if (current) {
      setHover("")
      setSpot(current.id)
      setHop("attention")
    }
  }
  return (
    <section className="flow" aria-label="Request path">
      <div className="overview">
        <div>
          <h1>Request path</h1>
          <p>Follow the handoff from Agentplace Luna to the private CRM.</p>
        </div>
        <div className="metrics">
          {metrics.map(([id, label]) => {
            const count = group(id).length
            if (!count && (id === "blocked" || id === "pending")) return null
            return (
              <button
                key={id}
                className={"metric " + id}
                aria-pressed={hop === id}
                onClick={() => toggle(id)}
              >
                {id !== "source" && <i />}
                <strong>{count}</strong> {label}
              </button>
            )
          })}
        </div>
      </div>
      <div className="canvas">
        <div className="map-bar">
          <b>Gateway Worker</b>
          <div className="picks">
            {filter && (
              <button
                onClick={() => {
                  setFilter("")
                  setSpot("")
                }}
              >
                {services.find((s) => s.slug === filter)?.name}
                <X size={12} />
              </button>
            )}
            {hop && (
              <button onClick={() => toggle(hop)}>
                {names[hop as Hop] ?? metrics.find(([id]) => id === hop)?.[1]}
                <X size={12} />
              </button>
            )}
            {!filter && !hop && <span>Select a hop to see its requests</span>}
          </div>
          <b>Private Mock CRM Worker</b>
        </div>
        <div className="map">
          <div className="boundary">
            <span>
              <Cloud size={15} />
              Cloudflare Service Binding <code>CRM_SERVICE</code>
            </span>
          </div>
          <Beams routes={routes} focus={hover || hop} />
          <span className="tag incoming">{bookings.length} in</span>
          <span className="tag cached">{cached.length} cached</span>
          <span className="tag sent">{crm.length} to CRM</span>
          {hops.map((id) => {
            const [x, y, color] = nodes[id]
            const [cx, cy] = compact[id]
            const Icon = icons[id]
            return (
              <button
                key={id}
                data-hop={id}
                className="stage"
                aria-pressed={hop === id}
                style={
                  {
                    "--x": x + "%",
                    "--y": y + "%",
                    "--cx": cx + "%",
                    "--cy": cy + "%",
                    "--hue": id === "crm" ? "#c75d0b" : color,
                  } as CSSProperties
                }
                onMouseEnter={() => setHover(id)}
                onMouseLeave={() => setHover("")}
                onFocus={() => setHover(id)}
                onBlur={() => setHover("")}
                onClick={() => (id === "attention" && current ? showRetry() : toggle(id))}
              >
                <span className="stage-icon">
                  <Icon size={20} />
                </span>
                <strong>{names[id]}</strong>
                <small>{details[id]}</small>
              </button>
            )
          })}
          <p className="caption">Cached replies stop at the ledger. No CRM writes.</p>
          {target && (
            <Spotlight
              key={target.id}
              {...actions}
              trace={target}
              name={serviceName(target)}
              index={attention.indexOf(target)}
              count={attention.length}
              move={(i) => setSpot(attention[i]!.id)}
            />
          )}
        </div>
        <div className="notice">
          {current ? (
            <>
              <RefreshCw size={17} />
              <strong>{serviceName(current)}</strong>
              <span>{current.latest.message}</span>
              <button
                className="primary"
                onClick={
                  target
                    ? () => {
                        setSpot("")
                        setHop("")
                      }
                    : showRetry
                }
              >
                {target ? "Back to path" : "Inspect retry"}
                <ArrowRight size={14} />
              </button>
            </>
          ) : (
            <>
              <Check size={16} />
              <strong>{bookings.length ? "No retries or failures" : "Waiting for requests"}</strong>
              <span>
                {bookings.length
                  ? "Select a service below to narrow the path."
                  : "Send a booking to see its path."}
              </span>
            </>
          )}
        </div>
      </div>
      <h2>Requests by service</h2>
      <div className="queues">
        {queues.map(({ service, requests }) => (
          <button
            key={service.slug}
            className="queue"
            aria-pressed={filter === service.slug}
            onClick={() => {
              setSpot("")
              setFilter(filter === service.slug ? "" : service.slug)
            }}
          >
            <Rosette count={requests.length} total={max} active={requests.some(running)} />
            {service.name}
            <strong>{requests.length}</strong>
          </button>
        ))}
      </div>
    </section>
  )
}
