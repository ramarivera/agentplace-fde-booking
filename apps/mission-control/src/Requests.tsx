import { ArrowDown, ArrowUp, ChevronRight, Clock3, Copy, Search, X } from "lucide-react"
import { useState } from "react"
import {
  destination,
  labels,
  latency,
  running,
  stages,
  type Action,
  type Control,
  type Trace,
} from "./history"

const time = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
})

type Props = {
  traces: Trace[]
  services: Control["services"]
  selected?: Trace | undefined
  select: (id: string) => void
  act: (action: Action, trace: Trace) => void
  busy: boolean
}

export function Requests({ traces, services, selected, select, act, busy }: Props) {
  const [status, setStatus] = useState("")
  const [query, search] = useState("")
  const [ascending, reverse] = useState(false)
  const name = (slug: string) =>
    services.find((service) => service.slug === slug)?.name || slug || "Unknown service"
  const rows = traces.filter(
    (t) =>
      (!status || (status === "started" ? running(t) : status === t.status)) &&
      [t.id, t.latest.key, name(t.latest.service), t.status]
        .join(" ")
        .toLowerCase()
        .includes(query.toLowerCase().trim()),
  )
  if (ascending) rows.reverse()
  return (
    <section className="requests">
      <div className="requests-bar">
        <h2>
          Traces <span className="count">{rows.length}</span>
        </h2>
        <label className="select">
          {labels[status] || "All statuses"} ▾
          <select aria-label="Filter by status" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All statuses</option>
            {Object.entries(labels).map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="search">
          <Search size={14} />
          <input
            type="search"
            aria-label="Search requests"
            placeholder="Search trace, key or service"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        </label>
      </div>
      <div className={selected ? "split selected" : "split"}>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>
                  <button onClick={() => reverse(!ascending)}>
                    Time {ascending ? <ArrowUp /> : <ArrowDown />}
                  </button>
                </th>
                <th>Service</th>
                <th>Status</th>
                <th className="optional">Trace ID</th>
                <th>Duration</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((trace) => (
                <tr
                  key={trace.id}
                  className={selected?.id === trace.id ? "chosen" : ""}
                  onClick={() => select(trace.id)}
                >
                  <td>
                    <button aria-label={"Inspect " + trace.id} className="time">
                      {time.format(trace.latest.at)}
                    </button>
                  </td>
                  <td>{name(trace.latest.service)}</td>
                  <td>
                    <span className={"status " + trace.status}>{labels[trace.status] || trace.status}</span>
                  </td>
                  <td className="optional">
                    <code title={trace.id}>{trace.id.slice(0, 12)}</code>
                  </td>
                  <td>{running(trace) ? "—" : latency(trace.duration)}</td>
                  <td>
                    <ChevronRight size={14} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!rows.length && (
            <div className="empty">
              {query || traces.length
                ? "No matching requests"
                : "No requests in this view. Send a booking or change the filters."}
            </div>
          )}
        </div>
        {selected && (
          <aside key={selected.id} aria-label="Trace inspector" className="inspector">
            <div className="inspector-title">
              <h3>Trace waterfall</h3>
              <button aria-label="Close trace" onClick={() => select("")}>
                <X size={15} />
              </button>
            </div>
            <CopyField value={selected.id} label="Trace" />
            {selected.latest.key && <CopyField value={selected.latest.key} label="Reference" />}
            <div className="waterfall">
              {selected.entries.map((entry) => {
                const stage = stages.find((s) => s.id === destination(entry))
                const total = Math.max(1, selected.duration)
                const right = Math.min(98, ((selected.latest.at - entry.at) / total) * 100)
                return (
                  <div key={entry.id} className="span">
                    <strong>{stage?.name || entry.stage}</strong>
                    <span className="track">
                      <i
                        style={{
                          background: stage?.color,
                          right: right + "%",
                          width: Math.min(100 - right, Math.max(2, (entry.duration / total) * 100)) + "%",
                        }}
                      />
                    </span>
                    <small>{entry.status === "started" ? "Start" : latency(entry.duration)}</small>
                    <p>{entry.message || labels[entry.status]}</p>
                  </div>
                )
              })}
            </div>
            <div className="trace-actions">
              {selected.status === "unknown" ? (
                <button
                  className="primary"
                  disabled={busy || !selected.latest.key}
                  onClick={() => act("reconcile", selected)}
                >
                  <Clock3 size={14} />
                  Reconcile
                </button>
              ) : (
                (selected.status === "succeeded" || selected.status === "replayed") &&
                selected.latest.key && (
                  <>
                    <button className="button" disabled={busy} onClick={() => act("replay", selected)}>
                      Replay
                    </button>
                    <button className="button" disabled={busy} onClick={() => act("conflict", selected)}>
                      Test conflict
                    </button>
                  </>
                )
              )}
            </div>
          </aside>
        )}
      </div>
    </section>
  )
}

function CopyField({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      className="copy"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value)
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        } catch {
          setCopied(false)
        }
      }}
    >
      {label}
      <code title={value}>{value.slice(0, 16)}</code>
      {copied ? "Copied" : <Copy size={12} />}
    </button>
  )
}
