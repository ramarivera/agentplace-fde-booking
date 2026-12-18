import type { Service } from "./history"

const marks = {
  "whole-body-cryotherapy": (
    <g>
      {[0, 60, 120].map((angle) => (
        <path key={angle} transform={`rotate(${angle} 12 12)`} d="M12 1.8v20.4M9 4l3 3 3-3M9 20l3-3 3 3" />
      ))}
    </g>
  ),
  "infrared-sauna": <path d="M3 20h18M5.5 16c-4-5 4-7 0-12M12 16c-4-5 4-8 0-14M18.5 16c-4-5 4-7 0-12" />,
  "contrast-therapy": (
    <>
      <path d="M12 2C10 5 4 11 4 14a8 8 0 0 0 16 0c0-3-6-9-8-12Z" />
      <path d="M4.4 13c6-5 9.2 5 15.2 0M8 16a4.5 4.5 0 0 0 4 2.5" />
    </>
  ),
  "compression-recovery": (
    <>
      <ellipse cx="16" cy="12" rx="5.5" ry="8.5" />
      <ellipse cx="16" cy="12" rx="2.4" ry="4.8" />
      <path d="M16 3.5H8C.7 3.5.7 20.5 8 20.5h8M11.5 3.5c-7.3 0-7.3 17 0 17" />
    </>
  ),
  "red-light-therapy": (
    <>
      <circle cx="12" cy="12" r="4.4" />
      <path d="M12 1.5V5m0 14v3.5M1.5 12H5m14 0h3.5M4.7 4.7l2.4 2.4m9.8 9.8 2.4 2.4M4.7 19.3l2.4-2.4m9.8-9.8 2.4-2.4" />
    </>
  ),
} satisfies Record<Service["slug"], React.ReactNode>

export function ServiceIcon({ slug }: { slug: Service["slug"] }) {
  return (
    <svg
      aria-hidden="true"
      width="19"
      height="19"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {marks[slug]}
    </svg>
  )
}
