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
      trace = {
        id: event.traceId,
        latest: event,
        entries: [],
        duration: 0,
        status: recovered ? "reconciled" : event.status,
      }
      traces.set(event.traceId, trace)
    }
    trace.entries.push(event)
    trace.duration = Math.max(trace.duration, trace.latest.at - event.at + event.duration)
  }
  for (const trace of traces.values()) trace.entries.reverse()
  return Array.from(traces.values())
}

export function visits(trace: Trace, stage: Stage) {
  return trace.entries.some((entry) => entry.stage === stage.id || destination(entry) === stage.id)
}

export function latency(value: number) {
  return value >= 1000 ? (value / 1000).toFixed(2) + " s" : Math.round(value) + " ms"
}

export function percentile(values: number[]) {
  return values.length ? latency(values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!) : "—"
}
