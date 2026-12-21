/**
 * OpenTelemetry Protocol (OTLP/HTTP JSON) exporter.
 * Compatible with: OpenTelemetry Collector, Jaeger, Zipkin, Tempo, Datadog Agent, etc.
 */
import { httpRequest } from "../http.js";
import { logger } from "../logger.js";
import { newSpanId, newTraceId } from "../core/ids.js";
import { VERSION } from "../version.js";
import { BatchingExporter, type BatchingOptions, type SpanData } from "./base.js";

export interface OTLPExporterOptions extends BatchingOptions {
  /** Collector endpoint (default http://localhost:4318). `/v1/traces` is added if missing. */
  endpoint?: string;
  /** Extra headers, e.g. for authentication. */
  headers?: Record<string, string>;
  /** service.name resource attribute (default "genai-app"). */
  serviceName?: string;
  /** Verify TLS certificates (default true). */
  verifySsl?: boolean;
}

const SKIP_KEYS = new Set(["trace_id", "span_id", "parent_span_id", "timestamp", "duration_ms", "name", "status"]);

type OtlpValue =
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number }
  | { stringValue: string };

function toOtlpValue(value: unknown): OtlpValue {
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") {
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  if (typeof value === "bigint") return { intValue: value.toString() };
  if (typeof value === "string") return { stringValue: value };
  // Python's str() of a list/dict; JSON reads better in trace UIs.
  try {
    return { stringValue: JSON.stringify(value) };
  } catch {
    return { stringValue: String(value) };
  }
}

/** Sends spans to an OpenTelemetry Collector via OTLP HTTP (JSON encoding). */
export class OTLPExporter extends BatchingExporter {
  readonly endpoint: string;
  readonly headers: Record<string, string>;
  readonly serviceName: string;
  readonly verifySsl: boolean;

  constructor(opts: OTLPExporterOptions = {}) {
    super({ batchSize: opts.batchSize ?? 10, flushInterval: opts.flushInterval });
    let endpoint = (opts.endpoint ?? "http://localhost:4318").replace(/\/+$/, "");
    if (!endpoint.endsWith("/v1/traces")) endpoint += "/v1/traces";
    this.endpoint = endpoint;
    this.headers = opts.headers ?? {};
    this.serviceName = opts.serviceName ?? "genai-app";
    this.verifySsl = opts.verifySsl ?? true;
  }

  /** Convert internal span format to an OTLP ExportTraceServiceRequest. */
  convertToOtlp(spans: SpanData[]): Record<string, unknown> {
    const otlpSpans = spans.map((span) => {
      const ts = typeof span.timestamp === "string" ? Date.parse(span.timestamp) : NaN;
      const startMs = Number.isNaN(ts) ? Date.now() : ts;
      // BigInt keeps nanosecond values exact (they exceed Number.MAX_SAFE_INTEGER).
      const startNs = BigInt(Math.round(startMs)) * 1_000_000n;
      const durationMs = typeof span.duration_ms === "number" ? span.duration_ms : 0;
      const endNs = startNs + BigInt(Math.round(durationMs * 1e6));

      const attributes = Object.entries(span)
        .filter(([k, v]) => !SKIP_KEYS.has(k) && v !== undefined && v !== null)
        .map(([key, value]) => ({ key, value: toOtlpValue(value) }));

      const out: Record<string, unknown> = {
        traceId: (span.trace_id as string) ?? newTraceId(),
        spanId: (span.span_id as string) ?? newSpanId(),
        name: (span.name as string) ?? "unknown",
        kind: 1, // INTERNAL
        startTimeUnixNano: startNs.toString(),
        endTimeUnixNano: endNs.toString(),
        attributes,
        status: { code: span.is_error ? 2 : 1 }, // ERROR or OK
      };
      if (span.parent_span_id) out.parentSpanId = span.parent_span_id;
      return out;
    });

    return {
      resourceSpans: [
        {
          resource: { attributes: [{ key: "service.name", value: { stringValue: this.serviceName } }] },
          scopeSpans: [{ scope: { name: "genai-telemetry", version: VERSION }, spans: otlpSpans }],
        },
      ],
    };
  }

  protected async sendBatch(batch: SpanData[]): Promise<boolean> {
    if (!batch.length) return true;
    try {
      const res = await httpRequest(this.endpoint, {
        method: "POST",
        body: JSON.stringify(this.convertToOtlp(batch)),
        headers: { "Content-Type": "application/json", ...this.headers },
        verifySsl: this.verifySsl,
      });
      if (res.status !== 200) logger.error(`OTLP Error: HTTP ${res.status} ${res.body.slice(0, 200)}`);
      return res.status === 200;
    } catch (e) {
      logger.error(`OTLP Error: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }
}
