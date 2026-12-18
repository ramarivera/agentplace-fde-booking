import type { useControl } from "./client"

export type Control = ReturnType<typeof useControl>
export type Entry = Control["events"][number]
export type Service = Control["services"][number]
export type Action = Parameters<Control["run"]>[0]
export type Trace = {
  id: string
  latest: Entry
  entries: Entry[]
  duration: number
  status: string
}

export const stages = [
  { id: "validation", name: "Validation", detail: "Booking schema", color: "#D65B29" },
  { id: "ledger", name: "Claim ledger", detail: "Idempotency check", color: "#AC528E" },
  { id: "replayed", name: "Replay cache", detail: "Stored response", color: "#B37717" },
  { id: "crm", name: "CRM dispatch", detail: "Create booking", color: "#7755CE" },
  { id: "retry", name: "Retry queue", detail: "Temporary failure", color: "#788426" },
  { id: "unknown", name: "Pending outcome", detail: "Awaiting evidence", color: "#138B79" },
  { id: "reconcile", name: "Reconciliation", detail: "CRM lookup", color: "#3675C5" },
] as const

export type Stage = (typeof stages)[number]
export function destination(entry: Entry) {
  return ["unknown", "retry", "replayed"].includes(entry.status) ? entry.status : entry.stage
}

export const labels: Record<string, string> = {
  started: "In flight",
  succeeded: "Succeeded",
  replayed: "Replayed",
  failed: "Failed",
  unknown: "Unknown",
  conflict: "Conflict",
  invalid: "Invalid",
  reconciled: "Reconciled",
  retry: "Retrying",
}

export function running(trace: Trace) {
  return trace.status === "started" || trace.status === "retry"
}

export function groupHistory(events: Control["events"]): Trace[] {
  const traces = new Map<string, Trace>()
  const resolved = new Set<string>()
  for (const event of events) {
    if (event.status === "reconciled" && event.key) resolved.add(event.key)
    let trace = traces.get(event.traceId)
    if (!trace) {
      const recovered = event.status === "unknown" && resolved.has(event.key)
      const retrying = event.status === "started" && (event.attempt?.number ?? 0) > 1
      trace = {
        id: event.traceId,
        latest: event,
        entries: [],
        duration: 0,
        status: recovered ? "reconciled" : retrying ? "retry" : event.status,
      }
      traces.set(event.traceId, trace)
    }
    trace.entries.push(event)
    trace.duration = Math.max(trace.duration, trace.latest.at - event.at + event.duration)
  }
  for (const trace of traces.values()) trace.entries.reverse()
  return Array.from(traces.values())
}

export function latency(value: number) {
  return value >= 1000 ? (value / 1000).toFixed(2) + " s" : Math.round(value) + " ms"
}

export function percentile(values: number[]) {
  return values.length ? latency(values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!) : "—"
}

// A lookup supplies evidence for the original booking. Keep it in the waterfall
// and request log, but don't count a second booking for the same write.
export function bookingRequest(t: Trace) {
  return t.latest.stage !== "reconcile"
}

export function dispatched(t: Trace) {
  return t.entries.some((e) => e.stage === "crm")
}

export function outcome(t: Trace) {
  if (
    t.status === "replayed" ||
    (t.latest.stage === "ledger" && t.latest.message === "Read the saved outcome")
  )
    return "cache"
  if ((t.status === "succeeded" && dispatched(t)) || t.status === "reconciled") return "synced"
  if (t.status === "retry" || t.status === "unknown" || t.status === "failed") return "attention"
  if (t.status === "invalid" || t.status === "conflict") return "blocked"
  return "pending"
}

export function matches(t: Trace, hop: string) {
  if (!hop) return true
  if (!bookingRequest(t)) return false
  if (hop === "source") return true
  if (hop === "ledger") return t.latest.stage !== "validation"
  if (hop === "crm") return dispatched(t)
  return outcome(t) === hop
}
