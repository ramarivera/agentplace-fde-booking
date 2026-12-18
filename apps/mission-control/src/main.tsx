import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { ChevronDown, LockKeyhole, ListFilter, Plus, SlidersHorizontal, X } from "lucide-react"
import { useControl } from "./client"
import { Flow } from "./Flow"
import { Requests } from "./Requests"
import {
  groupHistory,
  labels,
  running,
  stages,
  visits,
  type Action,
  type Control,
  type Trace,
} from "./history"
import "./style.css"

function App() {
  const control = useControl()
  if (control.locked)
    return <TokenEntry unlock={control.unlock} rejected={control.error === "Unauthorized"} />
  if (!control.authorized)
    return (
      <main className="locked">
        <Brand />
        <h1 role="status">{control.error || "Connecting to Mission Control…"}</h1>
        <button className="button" onClick={control.lock}>
          Change token
        </button>
      </main>
    )
  return <Dashboard control={control} />
}

function TokenEntry({ unlock, rejected }: { unlock: Control["unlock"]; rejected: boolean }) {
  const field = useRef<HTMLInputElement>(null)
  function submit() {
    const input = field.current
    if (!input) return
    input.blur()
    const value = input.value.trim()
    input.value = ""
    if (value) unlock(value)
  }
  return (
    <main className="locked">
      <Brand />
      <h1>Unlock Mission Control</h1>
      <label>
        Operator token
        <input
          ref={field}
          type="password"
          name="operator-key-ephemeral"
          autoComplete="off"
          data-1p-ignore=""
          data-lpignore="true"
          data-bwignore="true"
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault()
              submit()
            }
          }}
        />
      </label>
      {rejected && <p role="alert">Token rejected. Check your operator token.</p>}
      <button type="button" className="primary" onClick={submit}>
        Unlock
      </button>
    </main>
  )
}

function Dashboard({ control }: { control: Control }) {
  const { services, events, connected, error, chaos, configure, run, lock } = control
  const traces = useMemo(() => groupHistory(events), [events])
  const [selectedId, select] = useState("")
  const [filter, updateFilter] = useState("")
  const [status, updateStatus] = useState("")
  const [panel, open] = useState<"booking" | "chaos" | null>(null)
  const [closing, setClosing] = useState(false)
  const closePanel = () => {
    if (!panel) return
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) open(null)
    else setClosing(true)
  }
  const finishClose = () => {
    open(null)
    setClosing(false)
  }
  const [failure, setFailure] = useState("")
  const [busy, setBusy] = useState(false)
  const stage = stages.find((s) => s.id === filter)
  const filtered = traces.filter((t) => !filter || (stage ? visits(t, stage) : t.latest.service === filter))
  const rows = filtered.filter((t) => !status || (status === "started" ? running(t) : status === t.status))
  const selected = rows.find((t) => t.id === selectedId)
  const metrics = [
    ["", "Requests", filtered.length],
    ["started", "In flight", filtered.filter(running).length],
    ["succeeded", "Succeeded", filtered.filter((t) => t.status === "succeeded").length],
    ["unknown", "Unresolved", filtered.filter((t) => t.status === "unknown").length],
  ] as const
  const filterName = stage?.name || services.find((s) => s.slug === filter)?.name
  const changeFilter = (value: string) => {
    select("")
    updateFilter(value)
  }
  const changeStatus = (value: string) => {
    select("")
    updateStatus(value)
  }
  const perform = async (task: () => Promise<void>) => {
    setFailure("")
    setBusy(true)
    closePanel()
    try {
      await task()
    } catch (err) {
      setFailure(err instanceof Error ? err.message : "The request failed.")
    } finally {
      setBusy(false)
    }
  }
  const send = (action: Action, slug: string, key?: string) => {
    changeFilter("")
    changeStatus("")
    void perform(() => run(action, slug, key))
  }
  const act = (action: Action, trace: Trace) => send(action, trace.latest.service, trace.latest.key)
  const faults = Object.values(chaos).filter(Boolean).length

  return (
    <>
      <header>
        <div className="shell top">
          <Brand />
          <span className="slash">/</span>
          <span className="crumb">Mission Control</span>
          <span className={connected ? "live" : "live paused"}>
            <i />
            {connected ? "Live" : "Disconnected"}
          </span>
          <button
            className="button lock"
            type="button"
            aria-label="Lock Mission Control"
            title="Lock Mission Control"
            onClick={lock}
          >
            <LockKeyhole size={14} />
          </button>
          <button className="button" onClick={() => open("chaos")}>
            <SlidersHorizontal size={14} />
            Chaos{faults > 0 && <span className="faults">{faults}</span>}
          </button>
          <button className="primary" disabled={busy || !services.length} onClick={() => open("booking")}>
            <Plus size={15} />
            New booking
          </button>
        </div>
      </header>
      <main className="shell">
        {(failure || error) && (
          <div role="alert">
            {failure || error}
            {failure && (
              <button aria-label="Dismiss error" onClick={() => setFailure("")}>
                <X size={14} />
              </button>
            )}
          </div>
        )}
        <div className="overview">
          <h1>Operations</h1>
          <div className="metrics">
            {metrics.map(([value, name, count]) => (
              <button
                key={name}
                className={value ? "metric " + value : "metric"}
                aria-pressed={status === value}
                onClick={() => changeStatus(value === status ? "" : value)}
              >
                {value && <i />}
                {name}
                <strong>{count}</strong>
              </button>
            ))}
          </div>
          <label className="select">
            <ListFilter size={15} />
            {labels[status] || "All statuses"}
            <ChevronDown size={13} />
            <select
              aria-label="Filter by status"
              value={status}
              onChange={(e) => changeStatus(e.target.value)}
            >
              <option value="">All statuses</option>
              {Object.entries(labels).map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <Flow
          services={services}
          traces={selected ? [selected] : rows}
          connected={connected}
          filter={filter}
          setFilter={changeFilter}
          allTraces={traces}
        >
          <div className="picks">
            {filterName && (
              <button onClick={() => changeFilter("")}>
                <span>{filterName}</span>
                <X size={13} />
              </button>
            )}
            {selected && (
              <button onClick={() => select("")}>
                <span>Trace {selected.id.slice(0, 12)}</span>
                <X size={13} />
              </button>
            )}
          </div>
        </Flow>
        <Requests
          traces={rows}
          services={services}
          selected={selected}
          select={select}
          act={act}
          busy={busy}
        />
      </main>
      {panel === "booking" && (
        <Modal title="New booking" closing={closing} close={closePanel} finish={finishClose}>
          <form
            autoComplete="off"
            data-1p-ignore=""
            data-lpignore="true"
            data-bwignore="true"
            onSubmit={(e) => {
              e.preventDefault()
              const data = new FormData(e.currentTarget)
              send(data.has("invalid") ? "invalid" : "submit", String(data.get("service")))
            }}
          >
            <fieldset>
              <legend>Choose a service</legend>
              {services.map((service, i) => (
                <label key={service.slug} className="choice">
                  <input type="radio" name="service" value={service.slug} defaultChecked={i === 0} required />
                  {service.name}
                  <small>
                    {service.minutes} min · ${service.price}
                  </small>
                </label>
              ))}
            </fieldset>
            <label className="choice">
              <input type="checkbox" name="invalid" />
              Send invalid data to test validation
            </label>
            <button className="primary" disabled={busy}>
              Send booking
            </button>
          </form>
        </Modal>
      )}
      {panel === "chaos" && (
        <Modal title="Chaos controls" closing={closing} close={closePanel} finish={finishClose}>
          <Chaos chaos={chaos} busy={busy} apply={(data) => void perform(() => configure(data))} />
        </Modal>
      )}
    </>
  )
}

function Chaos({
  chaos,
  busy,
  apply,
}: {
  chaos: Control["chaos"]
  busy: boolean
  apply: (data: Control["chaos"]) => void
}) {
  const [settings, change] = useState(chaos)
  return (
    <form
      autoComplete="off"
      data-1p-ignore=""
      data-lpignore="true"
      data-bwignore="true"
      onSubmit={(e) => {
        e.preventDefault()
        apply(settings)
      }}
    >
      <p>These settings affect bookings sent to the mock CRM.</p>
      <label className="choice">
        <input
          type="checkbox"
          checked={settings.offline}
          onChange={(e) => change({ ...settings, offline: e.target.checked })}
        />
        Take the CRM offline
      </label>
      <label className="choice">
        <input
          type="checkbox"
          checked={settings.crashAfterAccept}
          onChange={(e) => change({ ...settings, crashAfterAccept: e.target.checked })}
        />
        Drop the response after acceptance
      </label>
      <label className="choice">
        Added latency in ms
        <input
          type="number"
          min="0"
          max="30000"
          required
          value={settings.latencyMs}
          onChange={(e) => change({ ...settings, latencyMs: Number(e.target.value) })}
        />
      </label>
      <label className="choice">
        Transient failures
        <input
          type="number"
          min="0"
          max="10"
          required
          value={settings.transient}
          onChange={(e) => change({ ...settings, transient: Number(e.target.value) })}
        />
      </label>
      <footer>
        <button
          type="button"
          className="button"
          onClick={() =>
            change({
              offline: false,
              crashAfterAccept: false,
              transient: 0,
              latencyMs: 0,
            })
          }
        >
          Reset
        </button>
        <button className="primary" disabled={busy}>
          Apply changes
        </button>
      </footer>
    </form>
  )
}

function Brand() {
  return (
    <span className="brand">
      <svg viewBox="0 0 28 26" width="26" height="24" fill="currentColor" aria-hidden="true">
        <path d="M8 1h20l-2.7 5H5.4zM4 9h19l-2.7 5H1.3zM0 17h12l-4.3 8H0z" />
      </svg>
      FormLab
    </span>
  )
}

function Modal({
  title,
  children,
  closing,
  close,
  finish,
}: {
  title: string
  children: ReactNode
  closing: boolean
  close: () => void
  finish: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  return (
    <dialog
      aria-label={title}
      ref={dialog}
      data-closing={closing}
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
      onAnimationEnd={(event) => {
        if (event.animationName === "dialog-out") finish()
      }}
    >
      <div className="inspector-title">
        <h2>{title}</h2>
        <button aria-label="Close dialog" onClick={close}>
          <X size={17} />
        </button>
      </div>
      {children}
    </dialog>
  )
}

createRoot(document.getElementById("root")!).render(<App />)
