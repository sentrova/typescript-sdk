/**
 * Splunk HTTP Event Collector (HEC) exporter.
 */
import { httpRequest } from "../http.js";
import { logger } from "../logger.js";
import { BatchingExporter, type BatchingOptions, type SpanData } from "./base.js";

export interface SplunkHECExporterOptions extends BatchingOptions {
  /** Splunk HEC URL (e.g. http://splunk:8088). `/services/collector/event` is added if missing. */
  hecUrl: string;
  /** HEC authentication token. */
  hecToken: string;
  /** Splunk index to write to (default "genai_traces"). */
  index?: string;
  /** Sourcetype for span events (default "genai:trace"). */
  sourcetype?: string;
  /** Verify TLS certificates (default false, like the Python SDK). */
  verifySsl?: boolean;
  /** Index for score events, span_type SCORE (default "genai_evals"). */
  scoreIndex?: string;
  /** Sourcetype for score events (default "genai:score"). */
  scoreSourcetype?: string;
}

/** Sends spans to Splunk via HTTP Event Collector (HEC). */
export class SplunkHECExporter extends BatchingExporter {
  readonly hecUrl: string;
  readonly hecToken: string;
  readonly index: string;
  readonly sourcetype: string;
  readonly scoreIndex: string;
  readonly scoreSourcetype: string;
  readonly verifySsl: boolean;

  constructor(opts: SplunkHECExporterOptions) {
    super({ batchSize: opts.batchSize ?? 1, flushInterval: opts.flushInterval });
    let url = opts.hecUrl.replace(/\/+$/, "");
    if (!url.endsWith("/services/collector/event")) url += "/services/collector/event";
    this.hecUrl = url;
    this.hecToken = opts.hecToken;
    this.index = opts.index ?? "genai_traces";
    this.sourcetype = opts.sourcetype ?? "genai:trace";
    this.scoreIndex = opts.scoreIndex ?? "genai_evals";
    this.scoreSourcetype = opts.scoreSourcetype ?? "genai:score";
    this.verifySsl = opts.verifySsl ?? false;
  }

  protected async sendBatch(batch: SpanData[]): Promise<boolean> {
    if (!batch.length) return true;
    const lines = batch.map((span) => {
      const isScore = span.span_type === "SCORE";
      const event: Record<string, unknown> = {
        index: isScore ? this.scoreIndex : this.index,
        sourcetype: isScore ? this.scoreSourcetype : this.sourcetype,
        source: "genai-telemetry",
        event: span,
      };
      // Use the span start as the event time (HEC otherwise uses arrival time)
      if (typeof span.timestamp === "string") {
        const ms = Date.parse(span.timestamp);
        if (!Number.isNaN(ms)) event.time = Math.round(ms) / 1000;
      }
      return JSON.stringify(event);
    });
    return this.send(lines.join("\n"));
  }

  private async send(payload: string): Promise<boolean> {
    try {
      const res = await httpRequest(this.hecUrl, {
        method: "POST",
        body: payload,
        headers: { Authorization: `Splunk ${this.hecToken}`, "Content-Type": "application/json" },
        verifySsl: this.verifySsl,
      });
      if (res.status !== 200) logger.error(`Splunk HEC Error: HTTP ${res.status} ${res.body.slice(0, 200)}`);
      return res.status === 200;
    } catch (e) {
      logger.error(`Splunk HEC Error: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /** Check if Splunk HEC is reachable. */
  override async healthCheck(): Promise<boolean> {
    try {
      return await this.sendBatch([{ event: "health_check", sourcetype: "genai:health" }]);
    } catch {
      return false;
    }
  }
}
