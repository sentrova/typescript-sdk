/**
 * Datadog exporter (direct Logs API integration).
 */
import { httpRequest } from "../http.js";
import { logger } from "../logger.js";
import { BatchingExporter, type BatchingOptions, type SpanData } from "./base.js";

export interface DatadogExporterOptions extends BatchingOptions {
  /** Datadog API key. */
  apiKey: string;
  /** Datadog site (default "datadoghq.com"; e.g. "datadoghq.eu", "us5.datadoghq.com"). */
  site?: string;
  /** Service name (default "genai-app"). */
  serviceName?: string;
  /** env tag (default "production"). */
  env?: string;
}

/** Sends spans directly to the Datadog Logs API. */
export class DatadogExporter extends BatchingExporter {
  private readonly apiKey: string;
  readonly site: string;
  readonly serviceName: string;
  readonly env: string;
  readonly endpoint: string;

  constructor(opts: DatadogExporterOptions) {
    super({ batchSize: opts.batchSize ?? 10, flushInterval: opts.flushInterval });
    this.apiKey = opts.apiKey;
    this.site = opts.site ?? "datadoghq.com";
    this.serviceName = opts.serviceName ?? "genai-app";
    this.env = opts.env ?? "production";
    this.endpoint = `https://http-intake.logs.${this.site}/api/v2/logs`;
  }

  protected async sendBatch(batch: SpanData[]): Promise<boolean> {
    if (!batch.length) return true;
    const logs = batch.map((span) => ({
      ddsource: "genai-telemetry",
      ddtags: `env:${this.env},service:${this.serviceName},span_type:${span.span_type ?? "unknown"},model:${span.model_name ?? "unknown"}`,
      hostname: (span.workflow_name as string) ?? "genai-app",
      service: this.serviceName,
      message: JSON.stringify(span),
    }));
    try {
      const res = await httpRequest(this.endpoint, {
        method: "POST",
        body: JSON.stringify(logs),
        headers: { "Content-Type": "application/json", "DD-API-KEY": this.apiKey },
      });
      const ok = res.status === 200 || res.status === 202;
      if (!ok) logger.error(`Datadog Error: HTTP ${res.status} ${res.body.slice(0, 200)}`);
      return ok;
    } catch (e) {
      logger.error(`Datadog Error: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }
}
