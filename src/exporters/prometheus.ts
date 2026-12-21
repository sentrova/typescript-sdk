/**
 * Prometheus Push Gateway exporter.
 */
import { basicAuth, httpRequest } from "../http.js";
import { logger } from "../logger.js";
import { BaseExporter, type SpanData } from "./base.js";

export interface PrometheusExporterOptions {
  /** URL of the Prometheus Push Gateway (default http://localhost:9091). */
  pushgatewayUrl?: string;
  /** Job name for metrics grouping (default "genai_telemetry"). */
  jobName?: string;
  /** Username for basic auth (optional). */
  username?: string;
  /** Password for basic auth (optional). */
  password?: string;
}

/** Escape a label value for the Prometheus text format. */
function label(v: unknown): string {
  return String(v ?? "unknown").replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/** Sends metrics to a Prometheus Push Gateway. */
export class PrometheusExporter extends BaseExporter {
  readonly pushgatewayUrl: string;
  readonly jobName: string;
  private readonly username?: string;
  private readonly password?: string;
  private inFlight = new Set<Promise<boolean>>();

  /** Running totals (same metrics as the Python SDK). */
  readonly metrics = {
    llm_requests_total: 0,
    llm_errors_total: 0,
    llm_input_tokens_total: 0,
    llm_output_tokens_total: 0,
    llm_duration_seconds: [] as number[],
  };

  constructor(opts: PrometheusExporterOptions = {}) {
    super();
    this.pushgatewayUrl = (opts.pushgatewayUrl ?? "http://localhost:9091").replace(/\/+$/, "");
    this.jobName = opts.jobName ?? "genai_telemetry";
    this.username = opts.username;
    this.password = opts.password;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "text/plain" };
    if (this.username && this.password) headers.Authorization = basicAuth(this.username, this.password);
    return headers;
  }

  /** Update metrics and push to the gateway. */
  override export(spanData: SpanData): Promise<boolean> {
    const m = this.metrics;
    m.llm_requests_total += 1;
    if (spanData.is_error) m.llm_errors_total += 1;
    m.llm_input_tokens_total += Number(spanData.input_tokens) || 0;
    m.llm_output_tokens_total += Number(spanData.output_tokens) || 0;
    m.llm_duration_seconds.push((Number(spanData.duration_ms) || 0) / 1000);
    // Keep memory bounded: only the last value is pushed (as a gauge).
    if (m.llm_duration_seconds.length > 1000) m.llm_duration_seconds.splice(0, m.llm_duration_seconds.length - 1000);

    const p = this.pushMetrics(spanData);
    this.inFlight.add(p);
    void p.finally(() => this.inFlight.delete(p));
    return p;
  }

  /** Render the current metrics in Prometheus text format. */
  render(spanData: SpanData): string {
    const model = label(spanData.model_name);
    const provider = label(spanData.model_provider);
    const workflow = label(spanData.workflow_name);
    const m = this.metrics;
    const durationSec = (Number(spanData.duration_ms) || 0) / 1000;
    const lines = [
      "# TYPE llm_requests_total counter",
      `llm_requests_total{model="${model}",provider="${provider}",workflow="${workflow}"} ${m.llm_requests_total}`,
      "# TYPE llm_errors_total counter",
      `llm_errors_total{model="${model}",provider="${provider}",workflow="${workflow}"} ${m.llm_errors_total}`,
      "# TYPE llm_input_tokens_total counter",
      `llm_input_tokens_total{model="${model}",provider="${provider}"} ${m.llm_input_tokens_total}`,
      "# TYPE llm_output_tokens_total counter",
      `llm_output_tokens_total{model="${model}",provider="${provider}"} ${m.llm_output_tokens_total}`,
      "# TYPE llm_duration_seconds gauge",
      `llm_duration_seconds{model="${model}",provider="${provider}"} ${durationSec}`,
    ];
    return lines.join("\n") + "\n";
  }

  private async pushMetrics(spanData: SpanData): Promise<boolean> {
    const url = `${this.pushgatewayUrl}/metrics/job/${encodeURIComponent(this.jobName)}`;
    try {
      const res = await httpRequest(url, { method: "POST", body: this.render(spanData), headers: this.headers() });
      const ok = res.status === 200 || res.status === 202;
      if (!ok) logger.error(`Prometheus Push Error: HTTP ${res.status} ${res.body.slice(0, 200)}`);
      return ok;
    } catch (e) {
      logger.error(`Prometheus Push Error: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  override async flush(): Promise<void> {
    await Promise.all([...this.inFlight]);
  }
}
