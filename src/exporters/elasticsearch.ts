/**
 * Elasticsearch exporter (bulk API). Works with OpenSearch too.
 */
import { basicAuth, httpRequest } from "../http.js";
import { logger } from "../logger.js";
import { BatchingExporter, type BatchingOptions, type SpanData } from "./base.js";

export interface ElasticsearchExporterOptions extends BatchingOptions {
  /** Elasticsearch host URLs, used round-robin (default ["http://localhost:9200"]). */
  hosts?: string[];
  /** Index name prefix; the date is appended (genai-traces-2026.12.20). */
  index?: string;
  /** API key for authentication. */
  apiKey?: string;
  /** Username for basic auth. */
  username?: string;
  /** Password for basic auth. */
  password?: string;
  /** Verify TLS certificates (default true). */
  verifySsl?: boolean;
}

function localDateStamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}`;
}

/** Sends spans to Elasticsearch. */
export class ElasticsearchExporter extends BatchingExporter {
  readonly hosts: string[];
  readonly index: string;
  private readonly apiKey?: string;
  private readonly username?: string;
  private readonly password?: string;
  readonly verifySsl: boolean;
  private hostIndex = 0;

  constructor(opts: ElasticsearchExporterOptions = {}) {
    super({ batchSize: opts.batchSize ?? 1, flushInterval: opts.flushInterval });
    this.hosts = opts.hosts?.length ? opts.hosts : ["http://localhost:9200"];
    this.index = opts.index ?? "genai-traces";
    this.apiKey = opts.apiKey;
    this.username = opts.username;
    this.password = opts.password;
    this.verifySsl = opts.verifySsl ?? true;
  }

  /** Round-robin host selection. */
  private nextHost(): string {
    const host = this.hosts[this.hostIndex % this.hosts.length]!;
    this.hostIndex += 1;
    return host.replace(/\/+$/, "");
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.apiKey) headers.Authorization = `ApiKey ${this.apiKey}`;
    else if (this.username && this.password) headers.Authorization = basicAuth(this.username, this.password);
    return headers;
  }

  override async export(spanData: SpanData): Promise<boolean> {
    // Add @timestamp for Elasticsearch
    if (!("@timestamp" in spanData)) {
      spanData["@timestamp"] = spanData.timestamp ?? new Date().toISOString();
    }
    return super.export(spanData);
  }

  protected async sendBatch(batch: SpanData[]): Promise<boolean> {
    if (!batch.length) return true;
    const lines: string[] = [];
    for (const span of batch) {
      lines.push(JSON.stringify({ index: { _index: `${this.index}-${localDateStamp()}` } }));
      lines.push(JSON.stringify(span));
    }
    const url = `${this.nextHost()}/_bulk`;
    try {
      const res = await httpRequest(url, {
        method: "POST",
        body: lines.join("\n") + "\n",
        headers: { ...this.headers(), "Content-Type": "application/x-ndjson" },
        verifySsl: this.verifySsl,
      });
      const ok = res.status === 200 || res.status === 201;
      if (!ok) logger.error(`Elasticsearch Error: HTTP ${res.status} ${res.body.slice(0, 200)}`);
      return ok;
    } catch (e) {
      logger.error(`Elasticsearch Error: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /** Check if Elasticsearch is reachable. */
  override async healthCheck(): Promise<boolean> {
    try {
      const res = await httpRequest(`${this.nextHost()}/_cluster/health`, {
        headers: this.headers(),
        verifySsl: this.verifySsl,
        timeoutMs: 5000,
      });
      return res.status === 200;
    } catch {
      return false;
    }
  }
}
