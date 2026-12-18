import { Context, Effect, Exit, Layer, Option, Tracer } from "effect";
import { type SpanRecord } from "../domain/contracts.ts";

export interface SpanCollectorShape {
  readonly record: (span: SpanRecord) => Effect.Effect<void>;
  readonly getByTraceId: (traceId: string) => Effect.Effect<readonly SpanRecord[]>;
  readonly getRecent: (limit?: number) => Effect.Effect<readonly SpanRecord[]>;
  readonly clear: () => Effect.Effect<void>;
  readonly tracer: Tracer.Tracer;
}

function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

function makeCapturingTracer(buffer: SpanRecord[], maxSpans: number): Tracer.Tracer {
  return Tracer.make({
    span(options) {
      const parentSpan = Option.isSome(options.parent) ? options.parent.value : undefined;
      const traceId = parentSpan ? parentSpan.traceId : randomHex(16);
      const spanId = randomHex(8);
      const parentSpanId = parentSpan ? parentSpan.spanId : undefined;
      const startMs = Date.now();
      const startPerf = performance.now();
      const attrs = new Map<string, unknown>();

      let status: Tracer.SpanStatus = {
        _tag: "Started",
        startTime: options.startTime,
      };

      const span: Tracer.Span = {
        _tag: "Span",
        name: options.name,
        spanId,
        traceId,
        parent: options.parent,
        annotations: options.annotations,
        links: options.links,
        kind: options.kind,
        sampled: options.sampled,
        attributes: attrs,
        get status() {
          return status;
        },
        end(endTime, exit) {
          status = {
            _tag: "Ended",
            startTime: options.startTime,
            endTime,
            exit,
          };
          const durationMs = Math.max(0.1, Number((performance.now() - startPerf).toFixed(2)));
          const safeAttrs: Record<string, string | number | boolean> = {};
          for (const [k, v] of attrs.entries()) {
            if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
              safeAttrs[k] = v;
            }
          }
          buffer.push({
            traceId,
            spanId,
            parentSpanId,
            name: options.name,
            startMs,
            durationMs,
            status: Exit.isSuccess(exit) ? "ok" : "error",
            attributes: safeAttrs,
          });
          if (buffer.length > maxSpans) {
            buffer.splice(0, buffer.length - maxSpans);
          }
        },
        attribute(key, value) {
          attrs.set(key, value);
        },
        event() {
          // Recorded via span attributes/journal
        },
        addLinks(links) {
          options.links.push(...links);
        },
      };

      return span;
    },
  });
}

export class SpanCollector extends Context.Service<SpanCollector, SpanCollectorShape>()(
  "SpanCollector"
) {
  static makeLayer(maxSpans = 600): Layer.Layer<SpanCollector> {
    return Layer.sync(SpanCollector, () => {
      const buffer: SpanRecord[] = [];
      const tracer = makeCapturingTracer(buffer, maxSpans);

      return {
        record: (span) =>
          Effect.sync(() => {
            buffer.push(span);
            if (buffer.length > maxSpans) {
              buffer.splice(0, buffer.length - maxSpans);
            }
          }),
        getByTraceId: (traceId) =>
          Effect.sync(() => buffer.filter((s) => s.traceId === traceId)),
        getRecent: (limit = 200) =>
          Effect.sync(() => buffer.slice(-limit)),
        clear: () =>
          Effect.sync(() => {
            buffer.length = 0;
          }),
        tracer,
      };
    });
  }
}
