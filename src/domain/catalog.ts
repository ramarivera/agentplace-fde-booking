export const SERVICE_SLUGS = [
  "hvac-tune-up",
  "plumbing-emergency",
  "electrical-panel-audit",
  "smart-thermostat-install",
  "water-heater-service",
] as const;

export type ServiceSlug = (typeof SERVICE_SLUGS)[number];

export interface ServiceDefinition {
  readonly slug: ServiceSlug;
  readonly name: string;
  readonly category: "HVAC" | "Plumbing" | "Electrical";
  readonly durationMinutes: number;
  readonly basePriceUsd: number;
  readonly responseSla: string;
  readonly summary: string;
}

export const DEFAULT_TENANT_ID = "apex-home";
export const DEFAULT_TENANT_NAME = "Apex Home Systems";

export const SERVICE_CATALOG: readonly ServiceDefinition[] = [
  {
    slug: "hvac-tune-up",
    name: "HVAC Seasonal Tune-Up",
    category: "HVAC",
    durationMinutes: 90,
    basePriceUsd: 149,
    responseSla: "Next-day window",
    summary: "Full coil cleaning, refrigerant pressure check, airflow calibration, and filter replacement.",
  },
  {
    slug: "plumbing-emergency",
    name: "Emergency Plumbing Dispatch",
    category: "Plumbing",
    durationMinutes: 60,
    basePriceUsd: 215,
    responseSla: "Under 2 hours",
    summary: "Rapid dispatch for burst pipes, active leaks, shutoff valve failures, and severe drain backups.",
  },
  {
    slug: "electrical-panel-audit",
    name: "Electrical Panel Inspection",
    category: "Electrical",
    durationMinutes: 75,
    basePriceUsd: 175,
    responseSla: "Same-week window",
    summary: "Thermal load scan, breaker health test, grounding check, and EV-charger readiness report.",
  },
  {
    slug: "smart-thermostat-install",
    name: "Smart Thermostat Installation",
    category: "HVAC",
    durationMinutes: 60,
    basePriceUsd: 160,
    responseSla: "Within 48 hours",
    summary: "C-wire verification, mounting, multi-stage HVAC wiring, and app scheduling walkthrough.",
  },
  {
    slug: "water-heater-service",
    name: "Water Heater Repair & Flush",
    category: "Plumbing",
    durationMinutes: 90,
    basePriceUsd: 185,
    responseSla: "Next-day window",
    summary: "Tank sediment flush, anode rod inspection, thermostat calibration, and pressure relief valve test.",
  },
] as const;

export const SERVICE_BY_SLUG: Readonly<Record<ServiceSlug, ServiceDefinition>> =
  Object.fromEntries(SERVICE_CATALOG.map((item) => [item.slug, item])) as Record<
    ServiceSlug,
    ServiceDefinition
  >;
