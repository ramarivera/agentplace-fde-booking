import { useLayoutEffect, useRef, useState } from "react"
import { destination, running, stages, visits, type Service, type Trace } from "./history"

export function strand(x0: number, y0: number, x1: number, y1: number, k: number) {
  const w = x1 - x0,
    dy = y1 - y0
  const mx = x0 + w / 2,
    my = y0 + dy / 2
  const a = 0.148 * w,
    b = 0.179 * w
  const h = 0.21 * dy + ((k / 4) * w) / 14
  return ["M", x0, y0, "C", x0 + a, y0, mx - b, my - h, mx, my, "C", mx + b, my + h, x1 - a, y1, x1, y1].join(
    " ",
  )
}

const phases = [0.11, 0.486, 0.777] as const
const strands = [-4, -3, -2, -1, 0, 1, 2, 3, 4]
const lengths = new WeakMap<SVGPathElement, { d: string; value: number }>()

function animateTravelers(svg: SVGSVGElement | null) {
  if (!svg) return
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)")
  const particles = Array.from(svg.querySelectorAll<SVGCircleElement>("[data-particle]"), (dot) => {
    const path = dot.parentElement!.querySelector<SVGPathElement>("[data-center]")!
    const d = path.getAttribute("d")!
    let cached = lengths.get(path)
    if (!cached || cached.d !== d) {
      cached = { d, value: path.getTotalLength() }
      lengths.set(path, cached)
    }
    return { dot, path, length: cached.value, phase: Number(dot.dataset.phase) }
  })
  if (!particles.length) return
  let frame = 0
  const draw = (now: number) => {
    for (const { dot, path, length, phase } of particles) {
      const point = path.getPointAtLength(((now / 4800 + phase) % 1) * length)
      dot.setAttribute("cx", String(point.x))
      dot.setAttribute("cy", String(point.y))
    }
    if (!reduced.matches) frame = requestAnimationFrame(draw)
  }
  const restart = () => {
    cancelAnimationFrame(frame)
    draw(performance.now())
  }
  restart()
  reduced.addEventListener("change", restart)
  return () => {
    reduced.removeEventListener("change", restart)
    cancelAnimationFrame(frame)
  }
}

type Props = {
  services: readonly Service[]
  traces: Trace[]
  focus: string
  live: boolean
}

export function Beams({ services, traces, focus, live }: Props) {
  const svg = useRef<SVGSVGElement>(null)
  const [{ width, height }, resize] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (entry) resize({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(svg.current!)
    return () => observer.disconnect()
  }, [])

  const routes = services.flatMap((service, i) => {
    const matches = traces.filter((t) => t.latest.service === service.slug)
    return stages.map(({ id, color }, j) => {
      const recent = matches.some((t) => visits(t, stages[j]!))
      const here = matches.filter((t) => destination(t.latest) === id)
      const waiting = here.some((t) => t.status === "unknown" || t.status === "retry")
      const active = live && here.some((t) => running(t) && t.status !== "retry")
      // Keep a traveler gliding on every connected route that has carried traffic,
      // even when nothing is in flight right now.
      const flowing = recent && !(waiting && !active)
      const dim = focus && focus !== service.slug && focus !== id
      const opacity = dim ? 0.065 : 1
      const ribbon = waiting && !active ? 0 : active || focus ? 1 : 0.35
      const y0 = ((i + 0.5) * height) / services.length
      const y1 = ((j + 0.5) * height) / stages.length
      const key = service.slug + "/" + id
      const path = (k: number) => strand(0, y0, width, y1, k)
      return {
        key,
        y0,
        y1,
        path,
        color,
        recent,
        active,
        flowing,
        waiting,
        opacity,
        ribbon,
        phase: phases[(i + j) % 3],
      }
    })
  })
  // Keep active ribbons above the faded routes at shared ports.
  routes.sort((a, b) => Number(a.active) - Number(b.active))
  const signature = routes
    .filter((r) => r.flowing)
    .map((r) => r.key + r.y0)
    .join()
  useLayoutEffect(() => animateTravelers(svg.current), [signature, width, height])
  return (
    <svg className="beams" ref={svg} aria-hidden="true">
      {width > 0 &&
        routes.map(({ key, color, recent, active, flowing, waiting, opacity, ribbon, path, phase }) => (
          <g key={key} data-beam={active ? key : undefined} style={{ opacity: recent ? opacity : 0 }}>
            <g fill="none" stroke={color} style={{ opacity: ribbon }}>
              {strands.map((k) => (
                <path
                  key={k}
                  d={path(k)}
                  data-center={k === 0 ? "" : undefined}
                  strokeOpacity={0.55}
                  strokeWidth={1}
                />
              ))}
            </g>
            {waiting && !active && (
              <path
                d={path(0)}
                fill="none"
                stroke={color}
                strokeWidth={2}
                strokeDasharray="0 5.2"
                strokeLinecap="round"
              />
            )}
            <circle
              className="particle"
              paintOrder="stroke"
              data-particle={flowing ? key : undefined}
              data-phase={phase}
              style={{ opacity: active ? 1 : flowing ? 0.85 : 0 }}
              r={2.4}
              fill={`color-mix(in srgb, ${color} 74%, black)`}
              stroke="white"
              strokeWidth={1}
            />
          </g>
        ))}
      {routes.map(({ key, y0, y1, color, recent, opacity }) => (
        <g
          key={"port/" + key}
          fill={color}
          stroke="white"
          strokeWidth={2.5}
          paintOrder="stroke"
          style={{ opacity: recent ? opacity : 0 }}
        >
          <circle cx={0} cy={y0} r={2.75} />
          <circle cx={width} cy={y1} r={2.75} />
        </g>
      ))}
    </svg>
  )
}
