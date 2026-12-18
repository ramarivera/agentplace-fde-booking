import { Cause, Effect, Exit, Layer, ManagedRuntime, Option, Tracer } from "effect";
import { BookingConductor } from "../conductor/booking-conductor.ts";
import { CapabilityRegistry } from "../conductor/capability-registry.ts";
import {
  DEFAULT_TENANT_ID,
  DEFAULT_TENANT_NAME,
  SERVICE_CATALOG,
} from "../domain/catalog.ts";
import {
  TenantId,
  type BookingSuccessPayload,
  type ChaosConfig,
  type LedgerRecord,
  type SpanRecord,
} from "../domain/contracts.ts";
import {
  ErrorCatalog,
  type BookingConductorError,
} from "../domain/errors.ts";
import { DownstreamCrmClient, type CrmStatusSnapshot } from "../services/downstream-crm.ts";
import { IdempotencyLedger, type LedgerMetrics } from "../services/idempotency-ledger.ts";
import { SpanCollector } from "../services/span-collector.ts";
import { renderMissionControlHtml } from "../ui/mission-control.ts";

export interface ActivityFeedEntry {
  readonly id: string;
  readonly timestamp: string;
  readonly status:
    | "SUCCEEDED"
    | "REPLAYED"
    | "VALIDATION_ERROR"
    | "CONFLICT_409"
    | "CRM_UNAVAILABLE"
    | "OUTCOME_UNKNOWN"
    | "RECONCILED";
  readonly httpStatus: number;
  readonly idempotencyKey?: string;
  readonly keySource?: string;
  readonly requestId?: string;
  readonly crmRecordId?: string;
  readonly serviceSlug?: string;
  readonly customerName?: string;
  readonly preferredTime?: string;
  readonly message: string;
  readonly payload?: unknown;
  readonly transitions?: LedgerRecord["transitions"];
  readonly traceId?: string;
  readonly spans: readonly SpanRecord[];
}

export interface BookingGatewayOptions {
  readonly tenantId?: string;
  readonly tenantName?: string;
  readonly stage?: string;
  readonly crmBaseUrl: string;
  readonly crmFetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  readonly d1Database?: D1Database;
  readonly webhookSecret?: string;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
}

export interface BookingGatewayApp {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly dispose: () => Promise<void>;
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      ...extraHeaders,
    },
  });
}

function formatErrorPayload(error: BookingConductorError): {
  readonly httpStatus: number;
  readonly body: Record<string, unknown>;
} {
  switch (error._tag) {
    case "ValidationError":
      return {
        httpStatus: error.httpStatus,
        body: {
          error: error._tag,
          code: error.code,
          message: error.message,
          issues: error.issues,
        },
      };
    case "IdempotencyConflictError":
      return {
        httpStatus: error.httpStatus,
        body: {
          error: error._tag,
          code: error.code,
          message: error.message,
          idempotencyKey: error.idempotencyKey,
          existingFingerprint: error.existingFingerprint,
          incomingFingerprint: error.incomingFingerprint,
        },
      };
    case "DownstreamUnavailableError":
      return {
        httpStatus: error.httpStatus,
        body: {
          error: error._tag,
          code: error.code,
          message: error.message,
          attempts: error.attempts,
          upstreamStatus: error.upstreamStatus,
          retryable: error.retryable,
        },
      };
    case "OutcomeUnknownError":
      return {
        httpStatus: error.httpStatus,
        body: {
          error: error._tag,
          code: error.code,
          message: error.message,
          idempotencyKey: error.idempotencyKey,
          requestId: error.requestId,
          reconciliationToken: error.reconciliationToken,
          reconcileEndpoint: error.reconcileEndpoint,
        },
      };
    case "UnauthorizedWebhookError":
      return {
        httpStatus: error.httpStatus,
        body: {
          error: error._tag,
          code: error.code,
          message: error.message,
        },
      };
    case "ReconcileNotFoundError":
      return {
        httpStatus: error.httpStatus,
        body: {
          error: error._tag,
          code: error.code,
          message: error.message,
          idempotencyKey: error.idempotencyKey,
        },
      };
    case "LedgerPersistenceError":
      return {
        httpStatus: error.httpStatus,
        body: {
          error: error._tag,
          code: error.code,
          message: error.message,
          operation: error.operation,
        },
      };
  }
}

export function createBookingGatewayApp(options: BookingGatewayOptions): BookingGatewayApp {
  const tenantId = TenantId.make(options.tenantId ?? DEFAULT_TENANT_ID);
  const tenantName = options.tenantName ?? DEFAULT_TENANT_NAME;
  const stage = options.stage ?? "dev";

  // Single typed application-root Layer assembly (Effect v4 Conductor Law)
  const spanCollectorLayer = SpanCollector.makeLayer(800);
  const tracerLayer = Layer.effect(
    Tracer.Tracer,
    Effect.gen(function* () {
      const collector = yield* SpanCollector;
      return collector.tracer;
    })
  ).pipe(Layer.provide(spanCollectorLayer));

  const ledgerLayer = options.d1Database
    ? IdempotencyLedger.makeD1Layer(options.d1Database)
    : IdempotencyLedger.inMemoryLayer;

  const crmLayer = DownstreamCrmClient.makeHttpLayer({
    baseUrl: options.crmBaseUrl,
    fetchFn: options.crmFetch,
    maxRetries: options.maxRetries ?? 2,
    baseDelayMs: options.baseDelayMs ?? 30,
  });

  const conductorLayer = BookingConductor.layer.pipe(
    Layer.provide(Layer.mergeAll(ledgerLayer, crmLayer))
  );

  const appLayer = Layer.mergeAll(
    spanCollectorLayer,
    tracerLayer,
    ledgerLayer,
    crmLayer,
    conductorLayer
  );

  const runtime = ManagedRuntime.make(appLayer);

  const activityFeed: ActivityFeedEntry[] = [];
  let totalGatewayRequests = 0;
  let validationFailures = 0;
  const sseListeners = new Set<(chunk: string) => void>();

  const pushActivity = (entry: ActivityFeedEntry) => {
    activityFeed.unshift(entry);
    if (activityFeed.length > 80) {
      activityFeed.length = 80;
    }
    const payload = `event: update\ndata: ${JSON.stringify({ type: "activity", entryId: entry.id })}

`;
    for (const send of sseListeners) {
      try {
        send(payload);
      } catch {
        sseListeners.delete(send);
      }
    }
  };

  const broadcastRefresh = () => {
    const payload = `event: update\ndata: ${JSON.stringify({ type: "refresh" })}

`;
    for (const send of sseListeners) {
      try {
        send(payload);
      } catch {
        sseListeners.delete(send);
      }
    }
  };

  const buildSnapshot = async () => {
    const data = await runtime.runPromise(
      Effect.gen(function* () {
        const ledger = yield* IdempotencyLedger;
        const crm = yield* DownstreamCrmClient;
        const spans = yield* SpanCollector;

        const [records, ledgerMetrics, recentSpans, crmSnapshot] = yield* Effect.all([
          ledger.listRecent(40),
          ledger.getMetrics(),
          spans.getRecent(150),
          crm.getSnapshot().pipe(
            Effect.catch(() =>
              Effect.succeed<CrmStatusSnapshot>({
                records: [],
                postInvocations: 0,
                chaos: { offline: true, failNextCount: 0, latencyMs: 0, crashAfterAccept: false },
              })
            )
          ),
        ]);

        return { records, ledgerMetrics, recentSpans, crmSnapshot };
      })
    );

    return {
      tenant: { id: tenantId, name: tenantName, stage },
      services: SERVICE_CATALOG,
      capabilities: Object.values(CapabilityRegistry).map((c) => ({
        id: c.id,
        kind: c.kind,
        binding: c.binding,
        autonomy: c.autonomy,
        idempotencyRequired: c.idempotencyRequired,
      })),
      metrics: {
        totalGatewayRequests,
        validationFailures,
        ledger: data.ledgerMetrics as LedgerMetrics,
        crmPostInvocations: data.crmSnapshot.postInvocations,
        crmRecordCount: data.crmSnapshot.records.length,
      },
      chaos: data.crmSnapshot.chaos,
      ledgerRecords: data.records,
      crmRecords: data.crmSnapshot.records,
      activityFeed,
      recentSpans: data.recentSpans,
    };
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
          "access-control-allow-headers":
            "content-type, idempotency-key, x-idempotency-key, x-caller-id, x-webhook-secret",
        },
      });
    }

    if (request.method === "GET" && (pathname === "/" || pathname === "/mission-control")) {
      return new Response(
        renderMissionControlHtml({ tenantId, tenantName, stage }),
        {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }
      );
    }

    if (request.method === "GET" && pathname === "/api/health") {
      return jsonResponse({ ok: true, tenantId, tenantName, stage });
    }

    if (request.method === "GET" && pathname === "/api/services") {
      return jsonResponse({
        tenant: { id: tenantId, name: tenantName, stage },
        services: SERVICE_CATALOG,
      });
    }

    if (request.method === "GET" && pathname === "/api/events") {
      const snapshot = await buildSnapshot();
      return jsonResponse(snapshot);
    }

    if (request.method === "GET" && pathname === "/api/events/stream") {
      const encoder = new TextEncoder();
      let cleanup: (() => void) | undefined;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (chunk: string) => {
            controller.enqueue(encoder.encode(chunk));
          };
          sseListeners.add(send);
          send(`event: connected\ndata: ${JSON.stringify({ tenantId, stage })}

`);
          const heartbeat = setInterval(() => {
            try {
              send(`: ping ${Date.now()}

`);
            } catch {
              clearInterval(heartbeat);
              sseListeners.delete(send);
            }
          }, 15_000);
          cleanup = () => {
            clearInterval(heartbeat);
            sseListeners.delete(send);
          };
        },
        cancel() {
          cleanup?.();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
          "access-control-allow-origin": "*",
        },
      });
    }

    if (request.method === "GET" && pathname === "/api/chaos") {
      const snapshot = await buildSnapshot();
      return jsonResponse({ chaos: snapshot.chaos });
    }

    if (request.method === "POST" && pathname === "/api/chaos") {
      const patch = (await request.json().catch(() => ({}))) as Partial<ChaosConfig>;
      const exit = await runtime.runPromiseExit(
        Effect.gen(function* () {
          const crm = yield* DownstreamCrmClient;
          return yield* crm.setChaos(patch);
        })
      );
      if (Exit.isSuccess(exit)) {
        broadcastRefresh();
        return jsonResponse({ chaos: exit.value });
      }
      return jsonResponse({ error: "Failed to update chaos config" }, 502);
    }

    if (request.method === "POST" && pathname === "/api/bookings") {
      totalGatewayRequests += 1;

      if (options.webhookSecret) {
        const supplied = request.headers.get("x-webhook-secret");
        if (supplied !== options.webhookSecret) {
          return jsonResponse(
            {
              error: "UnauthorizedWebhookError",
              code: ErrorCatalog.UnauthorizedWebhookError.code,
              message: "Missing or invalid X-Webhook-Secret header.",
            },
            401
          );
        }
      }

      let rawBody: unknown;
      try {
        rawBody = await request.json();
      } catch {
        validationFailures += 1;
        pushActivity({
          id: `act_${crypto.randomUUID().slice(0, 10)}`,
          timestamp: new Date().toISOString(),
          status: "VALIDATION_ERROR",
          httpStatus: 400,
          message: "Request body is not valid JSON.",
          spans: [],
        });
        return jsonResponse(
          {
            error: "ValidationError",
            code: ErrorCatalog.ValidationError.code,
            message: "Request body must be valid JSON.",
            issues: [{ field: "body", message: "Invalid JSON syntax." }],
          },
          400
        );
      }

      const rawIdempotencyKey =
        request.headers.get("idempotency-key") ??
        request.headers.get("x-idempotency-key") ??
        undefined;
      const callerId = request.headers.get("x-caller-id") ?? "agentplace-luna";

      const result = await runtime.runPromise(
        Effect.gen(function* () {
          const conductor = yield* BookingConductor;
          const spanCollector = yield* SpanCollector;
          const ledger = yield* IdempotencyLedger;

          let capturedTraceId: string | undefined;

          const wrapped = Effect.fn("Gateway.POST_/api/bookings")(function* () {
            const spanOpt = yield* Effect.serviceOption(Tracer.ParentSpan);
            if (Option.isSome(spanOpt)) {
              capturedTraceId = spanOpt.value.traceId;
            }
            return yield* conductor.submit(rawBody, {
              tenantId,
              callerId,
              rawIdempotencyKey,
            });
          });

          const exit = yield* Effect.exit(wrapped());
          const spans = capturedTraceId ? yield* spanCollector.getByTraceId(capturedTraceId) : [];

          if (Exit.isSuccess(exit)) {
            const payload = exit.value;
            const recOpt = yield* ledger.findByKey(payload.idempotencyKey).pipe(
              Effect.catch(() => Effect.succeed(Option.none<LedgerRecord>()))
            );
            return {
              ok: true as const,
              payload,
              traceId: capturedTraceId,
              spans,
              transitions: Option.isSome(recOpt) ? recOpt.value.transitions : undefined,
            };
          }

          const failureOpt = Cause.findErrorOption(exit.cause);
          if (Option.isSome(failureOpt)) {
            const err = failureOpt.value;
            const lookupKey =
              "idempotencyKey" in err && typeof err.idempotencyKey === "string"
                ? err.idempotencyKey
                : rawIdempotencyKey;
            const recOpt = lookupKey
              ? yield* ledger.findByKey(lookupKey).pipe(
                  Effect.catch(() => Effect.succeed(Option.none<LedgerRecord>()))
                )
              : Option.none<LedgerRecord>();
            return {
              ok: false as const,
              error: err,
              traceId: capturedTraceId,
              spans,
              transitions: Option.isSome(recOpt) ? recOpt.value.transitions : undefined,
            };
          }

          return {
            ok: false as const,
            defect: Cause.pretty(exit.cause),
            traceId: capturedTraceId,
            spans,
          };
        })
      );

      if (result.ok) {
        const p: BookingSuccessPayload = result.payload;
        const httpStatus = p.replayed ? 200 : 201;
        pushActivity({
          id: `act_${crypto.randomUUID().slice(0, 10)}`,
          timestamp: new Date().toISOString(),
          status: p.replayed ? "REPLAYED" : "SUCCEEDED",
          httpStatus,
          idempotencyKey: p.idempotencyKey,
          keySource: p.keySource,
          requestId: p.requestId,
          crmRecordId: p.crmRecord.crmRecordId,
          serviceSlug: p.crmRecord.serviceSlug,
          customerName: p.crmRecord.customer.name,
          preferredTime: p.crmRecord.preferredTime,
          message: p.replayed
            ? `Replayed cached CRM record ${p.crmRecord.crmRecordId} (CRM not called again)`
            : `Created CRM booking ${p.crmRecord.crmRecordId} for ${p.crmRecord.serviceName}`,
          payload: rawBody,
          transitions: result.transitions,
          traceId: result.traceId,
          spans: result.spans,
        });
        return jsonResponse(p, httpStatus, {
          "x-idempotency-key": p.idempotencyKey,
          "x-idempotency-replayed": p.replayed ? "true" : "false",
          ...(result.traceId ? { "x-trace-id": result.traceId } : {}),
        });
      }

      if ("error" in result && result.error) {
        const err = result.error;
        const formatted = formatErrorPayload(err);
        if (err._tag === "ValidationError") {
          validationFailures += 1;
        }
        const statusLabel: ActivityFeedEntry["status"] =
          err._tag === "ValidationError"
            ? "VALIDATION_ERROR"
            : err._tag === "IdempotencyConflictError"
              ? "CONFLICT_409"
              : err._tag === "OutcomeUnknownError"
                ? "OUTCOME_UNKNOWN"
                : "CRM_UNAVAILABLE";

        const rawObj = (rawBody && typeof rawBody === "object" ? rawBody : {}) as Record<string, unknown>;
        const rawCustomer = (rawObj.customer && typeof rawObj.customer === "object"
          ? rawObj.customer
          : {}) as Record<string, unknown>;

        pushActivity({
          id: `act_${crypto.randomUUID().slice(0, 10)}`,
          timestamp: new Date().toISOString(),
          status: statusLabel,
          httpStatus: formatted.httpStatus,
          idempotencyKey:
            "idempotencyKey" in err && typeof err.idempotencyKey === "string"
              ? err.idempotencyKey
              : rawIdempotencyKey,
          serviceSlug: typeof rawObj.serviceSlug === "string" ? rawObj.serviceSlug : undefined,
          customerName: typeof rawCustomer.name === "string" ? rawCustomer.name : undefined,
          preferredTime: typeof rawObj.preferredTime === "string" ? rawObj.preferredTime : undefined,
          message: err.message,
          payload: rawBody,
          transitions: result.transitions,
          traceId: result.traceId,
          spans: result.spans,
        });

        return jsonResponse(formatted.body, formatted.httpStatus, {
          ...(result.traceId ? { "x-trace-id": result.traceId } : {}),
        });
      }

      return jsonResponse(
        { error: "InternalError", message: "Unexpected defect while processing booking." },
        500
      );
    }

    if (request.method === "POST" && pathname.startsWith("/api/reconcile/")) {
      const key = decodeURIComponent(pathname.slice("/api/reconcile/".length));

      const result = await runtime.runPromise(
        Effect.gen(function* () {
          const conductor = yield* BookingConductor;
          const spanCollector = yield* SpanCollector;
          const ledger = yield* IdempotencyLedger;
          let capturedTraceId: string | undefined;

          const wrapped = Effect.fn("Gateway.POST_/api/reconcile")(function* () {
            const spanOpt = yield* Effect.serviceOption(Tracer.ParentSpan);
            if (Option.isSome(spanOpt)) {
              capturedTraceId = spanOpt.value.traceId;
            }
            return yield* conductor.reconcile(key);
          });

          const exit = yield* Effect.exit(wrapped());
          const spans = capturedTraceId ? yield* spanCollector.getByTraceId(capturedTraceId) : [];

          if (Exit.isSuccess(exit)) {
            const recOpt = yield* ledger.findByKey(key).pipe(
              Effect.catch(() => Effect.succeed(Option.none<LedgerRecord>()))
            );
            return {
              ok: true as const,
              data: exit.value,
              traceId: capturedTraceId,
              spans,
              transitions: Option.isSome(recOpt) ? recOpt.value.transitions : undefined,
            };
          }

          const failureOpt = Cause.findErrorOption(exit.cause);
          return {
            ok: false as const,
            error: Option.isSome(failureOpt) ? failureOpt.value : undefined,
            traceId: capturedTraceId,
            spans,
          };
        })
      );

      if (result.ok) {
        pushActivity({
          id: `act_${crypto.randomUUID().slice(0, 10)}`,
          timestamp: new Date().toISOString(),
          status: "RECONCILED",
          httpStatus: 200,
          idempotencyKey: result.data.idempotencyKey,
          crmRecordId: result.data.crmRecord?.crmRecordId,
          serviceSlug: result.data.crmRecord?.serviceSlug,
          customerName: result.data.crmRecord?.customer.name,
          preferredTime: result.data.crmRecord?.preferredTime,
          message: result.data.message,
          transitions: result.transitions,
          traceId: result.traceId,
          spans: result.spans,
        });
        return jsonResponse(result.data, 200);
      }

      if (result.error) {
        const formatted = formatErrorPayload(result.error);
        return jsonResponse(formatted.body, formatted.httpStatus);
      }

      return jsonResponse({ error: "Reconciliation failed" }, 500);
    }

    return jsonResponse({ error: "Not found", pathname }, 404);
  };

  return {
    fetch: fetchHandler,
    dispose: () => runtime.dispose(),
  };
}

// Default Cloudflare Worker entrypoint
export interface BookingGatewayWorkerEnv {
  readonly TENANT_ID?: string;
  readonly TENANT_NAME?: string;
  readonly STAGE?: string;
  readonly CRM_BASE_URL?: string;
  readonly WEBHOOK_SECRET?: string;
  readonly LEDGER_DB?: D1Database;
  readonly CRM_SERVICE?: Fetcher;
}

let workerInstance: BookingGatewayApp | undefined;

export default {
  async fetch(request: Request, env: BookingGatewayWorkerEnv): Promise<Response> {
    if (!workerInstance) {
      workerInstance = createBookingGatewayApp({
        tenantId: env.TENANT_ID ?? DEFAULT_TENANT_ID,
        tenantName: env.TENANT_NAME ?? DEFAULT_TENANT_NAME,
        stage: env.STAGE ?? "prod",
        crmBaseUrl: env.CRM_BASE_URL ?? "https://mock-crm.internal",
        crmFetch: env.CRM_SERVICE
          ? (input, init) => env.CRM_SERVICE!.fetch(input, init)
          : undefined,
        d1Database: env.LEDGER_DB,
        webhookSecret: env.WEBHOOK_SECRET,
      });
    }
    return workerInstance.fetch(request);
  },
};
