/**
 * Grafana Loki exporter.
 */
import { basicAuth, httpRequest } from "../http.js";
import { logger } from "../logger.js";
import { BatchingExporter, type BatchingOptions, type SpanData } from "./base.js";

export interface LokiExporterOptions extends BatchingOptions {
  /** Loki server URL (default http://localhost:3100). */
  url?: string;
  /** Multi-tenant organization id (X-Scope-OrgID). */
  tenantId?: string;
  /** Username for basic auth. */
  username?: string;
  /** Password for basic auth. */
  password?: string;
  /** Default labels for all log streams (default { job: "genai-telemetry" }). */
  labels?: Record<string, string>;
}

/** Sends spans to Grafana Loki as log lines. */
export class LokiExporter extends BatchingExporter {
  readonly url: string;
  readonly tenantId?: string;
  private readonly username?: string;
  private readonly password?: string;
  readonly labels: Record<string, string>;

  constructor(opts: LokiExporterOptions = {}) {
    super({ batchSize: opts.batchSize ?? 10, flushInterval: opts.flushInterval });
    this.url = (opts.url ?? "http://localhost:3100").replace(/\/+$/, "") + "/loki/api/v1/push";
    this.tenantId = opts.tenantId;
    this.username = opts.username;
    this.password = opts.password;
    this.labels = opts.labels ?? { job: "genai-telemetry" };
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.tenantId) headers["X-Scope-OrgID"] = this.tenantId;
    if (this.username && this.password) headers.Authorization = basicAuth(this.username, this.password);
    return headers;
  }

  /** Group spans into Loki streams by label set. */
  buildPayload(batch: SpanData[]): { streams: Array<{ stream: Record<string, string>; values: [string, string][] }> } {
    const streams = new Map<string, { stream: Record<string, string>; values: [string, string][] }>();
    for (const span of batch) {
      const labels: Record<string, string> = {
        ...this.labels,
        span_type: String(span.span_type ?? "UNKNOWN"),
        model_name: String(span.model_name ?? "unknown"),
        workflow_name: String(span.workflow_name ?? "unknown"),
      };
      const key = Object.keys(labels)
        .sort()
        .map((k) => `${k}="${labels[k]}"`)
        .join(",");
      let stream = streams.get(key);
      if (!stream) {
        stream = { stream: labels, values: [] };
        streams.set(key, stream);
      }
      // Timestamp in nanoseconds
      const tsNs = (BigInt(Date.now()) * 1_000_000n).toString();
      stream.values.push([tsNs, JSON.stringify(span)]);
    }
    return { streams: [...streams.values()] };
  }

  protected async sendBatch(batch: SpanData[]): Promise<boolean> {
    if (!batch.length) return true;
    try {
      const res = await httpRequest(this.url, {
        method: "POST",
        body: JSON.stringify(this.buildPayload(batch)),
        headers: this.headers(),
      });
      const ok = res.status === 200 || res.status === 204;
      if (!ok) logger.error(`Loki Error: HTTP ${res.status} ${res.body.slice(0, 200)}`);
      return ok;
    } catch (e) {
      logger.error(`Loki Error: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }
}
