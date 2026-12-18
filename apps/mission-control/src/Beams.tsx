import { useLayoutEffect, useRef, useState } from "react"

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

export const nodes = {
  source: [10.5, 48, "#8463ec"],
  ledger: [29.5, 48, "#8463ec"],
  cache: [50.8, 20, "#465df1"],
  crm: [75, 61, "#895cec"],
  synced: [90, 34, "#009e7e"],
  attention: [90, 75, "#ed7817"],
} as const
export type Hop = keyof typeof nodes

export const compact: Record<Hop, [number, number]> = {
  source: [16, 28],
  ledger: [31, 57],
  cache: [45, 14],
  crm: [72, 66],
  synced: [84, 32],
  attention: [84, 86],
}

export function Beams({
  routes,
  focus,
}: {
  routes: { from: Hop; to: Hop; count: number; active: boolean }[]
  focus: string
}) {
  const svg = useRef<SVGSVGElement>(null)
  const [{ width, height }, resize] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (entry) resize({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(svg.current!)
    return () => observer.disconnect()
  }, [])

  const signature = routes.map((r) => Number(r.count > 0)).join("")
  useLayoutEffect(() => animateTravelers(svg.current), [signature, width, height])
  return (
    <svg className="beams" ref={svg} aria-hidden="true">
      {width > 0 &&
        routes.map(({ from, to, count, active }, i) => {
          const positions = width + 2 < 740 ? compact : nodes
          const [x, y] = positions[from]
          const [end, bottom] = positions[to]
          const color = nodes[to][2]
          const port = positions === nodes ? 28 : 0
          const x0 = (width * x) / 100 + port,
            x1 = (width * end) / 100 - port
          const y0 = (height * y) / 100,
            y1 = (height * bottom) / 100
          // On phones, draw the braid in its own coordinate system so steep
          // connections retain their perpendicular spread.
          const upright = positions === compact
          const length = Math.hypot(x1 - x0, y1 - y0)
          const rotate = upright
            ? `translate(${x0} ${y0}) rotate(${(Math.atan2(y1 - y0, x1 - x0) * 180) / Math.PI})`
            : undefined
          const curve = (k: number) =>
            upright
              ? strand(19, 0, length - 19, 0, k * 1.6)
              : strand(x0, y0, x1, y1, k * Math.min(1.65, 392 / (x1 - x0)))
          const dim =
            focus &&
            focus !== "source" &&
            focus !== "ledger" &&
            from !== "source" &&
            focus !== to &&
            !(to === "crm" && ["synced", "attention", "pending"].includes(focus)) &&
            !(focus === "crm" && from === "crm")
          return (
            <g
              key={to}
              transform={rotate}
              data-route={to}
              data-beam={active ? to : undefined}
              style={{ opacity: !count ? 0.19 : dim ? 0.22 : 1 }}
            >
              <g fill="none" stroke={count ? color : "#969bb0"}>
                {(count ? strands : [0]).map((k) => (
                  <path
                    key={k}
                    d={curve(k)}
                    data-center={k === 0 ? "" : undefined}
                    strokeOpacity={0.55}
                    strokeWidth={1}
                    strokeDasharray={count ? undefined : "3 4"}
                  />
                ))}
              </g>
              {count > 0 && (
                <circle
                  className="particle"
                  paintOrder="stroke"
                  data-particle={to}
                  data-phase={phases[i % 3]}
                  style={{ opacity: active ? 1 : 0.85 }}
                  r={2.4}
                  fill={`color-mix(in srgb, ${color} 74%, black)`}
                  stroke="white"
                  strokeWidth={1}
                />
              )}
            </g>
          )
        })}
    </svg>
  )
}
