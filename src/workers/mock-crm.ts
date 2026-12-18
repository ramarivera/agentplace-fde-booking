import { DEFAULT_TENANT_ID, SERVICE_BY_SLUG, type ServiceSlug } from "../domain/catalog.ts";
import {
  CrmRecordId,
  IdempotencyKey,
  TenantId,
  type BookingSubmissionInput,
  type ChaosConfig,
  type CrmBookingRecord,
} from "../domain/contracts.ts";

export interface MockCrmApp {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly getPostInvocations: () => number;
  readonly getRecords: () => readonly CrmBookingRecord[];
  readonly getChaos: () => ChaosConfig;
  readonly setChaos: (patch: Partial<ChaosConfig>) => ChaosConfig;
  readonly reset: () => void;
}

const DEFAULT_CHAOS: ChaosConfig = {
  offline: false,
  failNextCount: 0,
  latencyMs: 0,
  crashAfterAccept: false,
};

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      ...extraHeaders,
    },
  });
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export function createMockCrmApp(defaultTenantId = DEFAULT_TENANT_ID): MockCrmApp {
  let chaos: ChaosConfig = { ...DEFAULT_CHAOS };
  let postInvocations = 0;
  let seq = 1000;
  const recordsByKey = new Map<string, CrmBookingRecord>();
  const recordsList: CrmBookingRecord[] = [];

  const setChaos = (patch: Partial<ChaosConfig>): ChaosConfig => {
    chaos = {
      offline: typeof patch.offline === "boolean" ? patch.offline : chaos.offline,
      failNextCount:
        typeof patch.failNextCount === "number" && Number.isFinite(patch.failNextCount)
          ? Math.max(0, Math.floor(patch.failNextCount))
          : chaos.failNextCount,
      latencyMs:
        typeof patch.latencyMs === "number" && Number.isFinite(patch.latencyMs)
          ? Math.min(10_000, Math.max(0, Math.floor(patch.latencyMs)))
          : chaos.latencyMs,
      crashAfterAccept:
        typeof patch.crashAfterAccept === "boolean"
          ? patch.crashAfterAccept
          : chaos.crashAfterAccept,
    };
    return { ...chaos };
  };

  const reset = () => {
    chaos = { ...DEFAULT_CHAOS };
    postInvocations = 0;
    seq = 1000;
    recordsByKey.clear();
    recordsList.length = 0;
  };

  const fetchHandler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "content-type, x-idempotency-key, x-tenant-id, x-request-id",
        },
      });
    }

    if (request.method === "GET" && pathname === "/crm/health") {
      return json({ ok: !chaos.offline, chaos, postInvocations, recordCount: recordsList.length });
    }

    if (request.method === "GET" && pathname === "/crm/chaos") {
      return json({ chaos });
    }

    if (request.method === "POST" && pathname === "/crm/chaos") {
      const body = (await request.json().catch(() => ({}))) as Partial<ChaosConfig>;
      return json({ chaos: setChaos(body) });
    }

    if (request.method === "POST" && pathname === "/crm/reset") {
      reset();
      return json({ ok: true, chaos });
    }

    if (request.method === "GET" && pathname === "/crm/requests") {
      return json({
        records: [...recordsList].reverse(),
        postInvocations,
        chaos,
      });
    }

    if (request.method === "GET" && pathname.startsWith("/crm/requests/by-key/")) {
      const key = decodeURIComponent(pathname.slice("/crm/requests/by-key/".length));
      if (chaos.offline) {
        return json({ error: "CRM offline during lookup" }, 503);
      }
      const existing = recordsByKey.get(key);
      if (!existing) {
        return json({ error: "Not found", idempotencyKey: key }, 404);
      }
      return json({ record: existing });
    }

    if (request.method === "POST" && pathname === "/crm/requests") {
      postInvocations += 1;

      if (chaos.latencyMs > 0) {
        await sleep(chaos.latencyMs);
      }

      if (chaos.offline) {
        return json(
          { error: "CRM_OFFLINE", message: "Simulated downstream CRM outage (chaos.offline=true)." },
          503
        );
      }

      if (chaos.failNextCount > 0) {
        chaos = { ...chaos, failNextCount: chaos.failNextCount - 1 };
        return json(
          {
            error: "CRM_TRANSIENT_503",
            message: `Simulated transient 503 failure (${chaos.failNextCount} remaining).`,
          },
          503
        );
      }

      const keyHeader = request.headers.get("x-idempotency-key") ?? `crm_${crypto.randomUUID().slice(0, 10)}`;
      const tenantHeader = request.headers.get("x-tenant-id") ?? defaultTenantId;
      const body = (await request.json()) as BookingSubmissionInput;

      // CRM-side safety net if key already exists (gateway prevents reaching here on replays)
      const existing = recordsByKey.get(keyHeader);
      if (existing) {
        return json({ record: existing, deduplicatedAtCrm: true }, 200);
      }

      seq += 1;
      const serviceDef = SERVICE_BY_SLUG[body.serviceSlug as ServiceSlug];
      const record: CrmBookingRecord = {
        crmRecordId: CrmRecordId.make(`CRM-${seq}`),
        idempotencyKey: IdempotencyKey.make(keyHeader),
        tenantId: TenantId.make(tenantHeader),
        serviceSlug: body.serviceSlug,
        serviceName: serviceDef ? serviceDef.name : body.serviceSlug,
        customer: body.customer,
        preferredTime: body.preferredTime,
        notes: body.notes,
        createdAt: new Date().toISOString(),
      };

      recordsByKey.set(keyHeader, record);
      recordsList.push(record);

      // Simulate a mid-flight crash right AFTER the CRM committed the record!
      // Automatically resets crashAfterAccept so reconciliation/subsequent tests behave cleanly.
      if (chaos.crashAfterAccept) {
        chaos = { ...chaos, crashAfterAccept: false };
        return json(
          {
            error: "SIMULATED_SOCKET_DROP_AFTER_COMMIT",
            message: "CRM committed the booking, then the network connection dropped before responding.",
          },
          502,
          { "x-ambiguous-outcome": "true" }
        );
      }

      return json({ record }, 201);
    }

    return json({ error: "Not found", pathname }, 404);
  };

  return {
    fetch: fetchHandler,
    getPostInvocations: () => postInvocations,
    getRecords: () => [...recordsList],
    getChaos: () => ({ ...chaos }),
    setChaos,
    reset,
  };
}

// Default Cloudflare Worker entrypoint
let workerApp: MockCrmApp | undefined;

export interface MockCrmWorkerEnv {
  readonly TENANT_ID?: string;
}

export default {
  async fetch(request: Request, env?: MockCrmWorkerEnv): Promise<Response> {
    if (!workerApp) {
      workerApp = createMockCrmApp(env?.TENANT_ID ?? DEFAULT_TENANT_ID);
    }
    return workerApp.fetch(request);
  },
};
